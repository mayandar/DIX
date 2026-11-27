// Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
// Description: Formula functions and calculators. Evaluates rp_functions formulas with formula_eval
// (sandboxed), resolving $REF(...) against reference values read through the read-only grant on
// schema ref, with DIX_4's best-fit rule (place or nearest ancestor with data; covering or nearest
// year; [a..b] year ranges return a series). When neither the place nor an ancestor has data, the
// Reference service's rollup of the place's children is used. A calculator chains functions: typed
// inputs -> steps -> named outputs.

use chrono::Datelike;
use dix_common::db::{Db, DbError};
use dix_common::params;
use futures::future::BoxFuture;
use serde_json::{Map, Value, json};

use crate::formula_eval::{Dummy, FormulaError, Resolver, V, evaluate_formula};
use crate::peers::Peers;
use crate::queries as q;

pub enum FnError {
    Formula(FormulaError),
    Db(DbError),
}

impl From<FormulaError> for FnError {
    fn from(e: FormulaError) -> Self {
        FnError::Formula(e)
    }
}
impl From<DbError> for FnError {
    fn from(e: DbError) -> Self {
        FnError::Db(e)
    }
}

fn ferr<T>(m: impl Into<String>) -> Result<T, FormulaError> {
    Err(FormulaError(m.into()))
}

pub fn this_year() -> i64 {
    chrono::Local::now().year() as i64
}

fn dberr(e: DbError) -> FormulaError {
    FormulaError(e.0)
}

/// Python's int(x) for a year argument.
fn int_of(v: &V) -> Result<i64, FormulaError> {
    match v {
        V::Int(i) => Ok(*i),
        V::Bool(b) => Ok(*b as i64),
        V::Float(f) => Ok(f.trunc() as i64),
        V::Str(s) => s.trim().parse().map_err(|_| FormulaError(format!("invalid literal for int() with base 10: '{s}'"))),
        other => ferr(format!("int() argument must be a string, a bytes-like object or a real number, not '{}'", other.py_str())),
    }
}

async fn resolve_geo(db: &Db, ref_id: &str, geo_id: &str) -> Result<Option<String>, FormulaError> {
    let mut candidate = geo_id.to_string();
    while !candidate.is_empty() {
        if db.one("SELECT 1 FROM ref.ref_items WHERE ref_id = %s AND geogra_id = %s LIMIT 1", &params![ref_id, candidate.as_str()]).await.map_err(dberr)?.is_some() {
            return Ok(Some(candidate));
        }
        let n = candidate.chars().count();
        candidate = if n > 5 { candidate.chars().take(n - 5).collect() } else { String::new() };
    }
    Ok(None)
}

/// The place's value combined from its children by the Reference service (its aggre_function).
async fn rollup(peers: &Peers, ref_id: &str, geo_id: &str, year: i64) -> Option<Value> {
    let rows = peers.get("reference", &format!("/ref/v1/references/{ref_id}/series"), &[("geo_id".into(), json!(geo_id))]).await.ok()?;
    let rows: Vec<&Value> = rows.as_array()?.iter().filter(|r| !r["value"].is_null()).collect();
    let yi = |r: &Value| r["year_ini"].as_i64().unwrap_or(0);
    let covering = rows.iter().find(|r| {
        let end = r["year_end"].as_i64().filter(|e| *e != 0).unwrap_or(yi(r));
        yi(r) <= year && year <= end
    });
    let pick = covering.or_else(|| rows.iter().min_by_key(|r| (yi(r) - year).abs()));
    pick.map(|r| r["value"].clone())
}

/// $REF(ref_id, geo, year) - one value, or a list for a [a..b] year range.
pub async fn ref_value(db: &Db, peers: &Peers, ref_id: &str, geo_id: &V, year: &V) -> Result<V, FormulaError> {
    let geo_text = if geo_id.truthy_pub() { geo_id.py_str() } else { String::new() };
    let Some(geo) = resolve_geo(db, ref_id, &geo_text).await? else {
        if geo_id.truthy_pub() && !matches!(year, V::List(_)) {
            let y = int_of(year)?;
            if let Some(v) = rollup(peers, ref_id, &geo_text, y).await {
                return Ok(V::from_json(&v));
            }
        }
        return ferr(format!("No data for reference '{ref_id}' at '{}', its ancestors or its children", geo_id.py_str()));
    };
    if let V::List(years) = year {
        // one value per year: a duplicated year must not weigh twice in avg()/sum() over the range
        let ys: Vec<i64> = years.iter().map(int_of).collect::<Result<_, _>>()?;
        let (lo, hi) = (ys.iter().min().copied().unwrap_or(0), ys.iter().max().copied().unwrap_or(0));
        let rows = db
            .all(
                "SELECT DISTINCT ON (year_ini) value FROM ref.ref_items
               WHERE ref_id = %s AND geogra_id = %s AND year_ini BETWEEN %s AND %s AND value IS NOT NULL
               ORDER BY year_ini, refit_id",
                &params![ref_id, geo.as_str(), lo, hi],
            )
            .await
            .map_err(dberr)?;
        if rows.is_empty() {
            return ferr(format!("No data for reference '{ref_id}' at '{geo}' in {lo}-{hi}"));
        }
        return Ok(V::List(rows.iter().map(|r| V::from_json(r.get("value").unwrap_or(&Value::Null))).collect()));
    }
    let y = int_of(year)?;
    let mut row = db
        .one(
            "SELECT value FROM ref.ref_items WHERE ref_id = %s AND geogra_id = %s
           AND %s BETWEEN year_ini AND COALESCE(year_end, year_ini) LIMIT 1",
            &params![ref_id, geo.as_str(), y],
        )
        .await
        .map_err(dberr)?;
    if row.is_none() {
        row = db
            .one("SELECT value FROM ref.ref_items WHERE ref_id = %s AND geogra_id = %s ORDER BY abs(year_ini - %s) LIMIT 1", &params![ref_id, geo.as_str(), y])
            .await
            .map_err(dberr)?;
    }
    match row.and_then(|r| r.get("value").cloned()).filter(|v| !v.is_null()) {
        Some(v) => Ok(V::from_json(&v)),
        None => ferr(format!("No data for reference '{ref_id}' at '{geo}', year {}", year.py_str())),
    }
}

impl V {
    pub fn truthy_pub(&self) -> bool {
        !matches!(self, V::None | V::Bool(false)) && *self != V::Int(0) && *self != V::Str(String::new()) && *self != V::Float(0.0)
    }
}

/// $ARG from the given values; $REF with real reference data (default place and year).
pub struct Real<'a> {
    pub db: &'a Db,
    pub peers: &'a Peers,
    pub values: Map<String, Value>,
    pub default_geo: V,
    pub default_year: V,
}

impl Resolver for Real<'_> {
    fn arg<'b>(&'b self, key: &'b V) -> BoxFuture<'b, Result<V, FormulaError>> {
        Box::pin(async move {
            match (key, self.values.get(&key.py_str())) {
                (V::Str(_), Some(v)) => Ok(V::from_json(v)),
                _ => ferr(format!("missing argument $ARG('{}')", key.py_str())),
            }
        })
    }
    fn reference<'b>(&'b self, args: Vec<V>) -> BoxFuture<'b, Result<V, FormulaError>> {
        Box::pin(async move {
            let ref_id = args[0].py_str();
            let geo = args.get(1).cloned().unwrap_or_else(|| self.default_geo.clone());
            let year = args.get(2).cloned().unwrap_or_else(|| self.default_year.clone());
            ref_value(self.db, self.peers, &ref_id, &geo, &year).await
        })
    }
}

/// Evaluate a stored function with real reference data. `args` feeds $ARG(); geoid/year default
/// to geo_id/year.
pub async fn evaluate_function(db: &Db, peers: &Peers, fnc_id: &str, args: &Map<String, Value>, geo_id: Option<&Value>, year: Option<&Value>) -> Result<Value, FnError> {
    let Some(fnc) = q::get_function(db, fnc_id).await? else {
        return Err(FormulaError(format!("Function '{fnc_id}' not found")).into());
    };
    let mut values = args.clone();
    if let Some(g) = geo_id.filter(|g| !g.is_null()) {
        values.entry("geoid").or_insert(g.clone());
    }
    if let Some(y) = year.filter(|y| !y.is_null()) {
        values.entry("year").or_insert(y.clone());
    }
    let res = Real {
        db,
        peers,
        default_geo: V::from_json(values.get("geoid").unwrap_or(&Value::Null)),
        default_year: V::from_json(values.get("year").unwrap_or(&Value::Null)),
        values: values.clone(),
    };
    let formula = fnc.get("formula").filter(|f| !f.is_null()).cloned().unwrap_or(json!({}));
    let stages = evaluate_formula(&formula, this_year(), &res).await?;
    let result = stages.get("finalCalculations").filter(|v| crate::truthy(v)).cloned().unwrap_or(json!({}));
    Ok(json!({"fnc_id": fnc_id, "name": fnc.get("name"), "result": result, "stages": stages,
              "citation": fnc.get("citation"), "disclaimer": fnc.get("disclaimer")}))
}

/// DIX_4's formula builder test: stand-in values for every $ARG and $REF (and system.currentYear).
pub async fn test_formula(formula: &Value, dummy_args: Map<String, Value>, dummy_refs: Map<String, Value>, current_year: Option<i64>) -> Result<Value, FormulaError> {
    let d = Dummy { args: dummy_args, refs: dummy_refs };
    Ok(json!({"stages": evaluate_formula(formula, current_year.unwrap_or_else(this_year), &d).await?}))
}

fn type_ok(t: &str, v: &Value) -> bool {
    match t {
        "number" => v.is_number() || v.is_boolean(),
        "integer" | "year" => ((v.is_i64() || v.is_u64()) && !v.is_f64()) || v.is_boolean(),
        "string" | "geo_id" => v.is_string(),
        _ => true,
    }
}

/// Runs a calculator (rpt.rp_calculators): inputs [{name, type, unit?, default?, required?}],
/// steps [{id, fnc_id, bind: {arg: {"input": name} | {"step": id, "key": out} | {"value": literal}}}],
/// outputs [{name, step, key, unit?}]. Unbound 'geoid' / 'year' fall back to inputs geo_id / year.
pub async fn run_calculator(db: &Db, peers: &Peers, calc_id: &str, inputs: &Map<String, Value>) -> Result<Value, FnError> {
    let Some(calc) = q::get_calculator(db, calc_id).await? else {
        return Err(FormulaError(format!("Calculator '{calc_id}' not found")).into());
    };
    let mut resolved = Map::new();
    for spec in calc.get("inputs").and_then(Value::as_array).into_iter().flatten() {
        let name = spec["name"].as_str().unwrap_or("").to_string();
        let value = match inputs.get(&name) {
            Some(v) => v.clone(),
            None => spec.get("default").cloned().unwrap_or(Value::Null),
        };
        if value.is_null() {
            if spec.get("required").is_none_or(|r| r.as_bool().unwrap_or(true)) {
                return Err(FormulaError(format!("input '{name}' is required")).into());
            }
            continue;
        }
        let t = spec.get("type").and_then(Value::as_str).unwrap_or("number");
        if ["number", "integer", "string", "geo_id", "year"].contains(&t) && !type_ok(t, &value) {
            return Err(FormulaError(format!("input '{name}' must be {t}")).into());
        }
        resolved.insert(name, value);
    }
    let mut steps: indexmap::IndexMap<String, Value> = indexmap::IndexMap::new();
    for step in calc.get("steps").and_then(Value::as_array).into_iter().flatten() {
        let mut args = Map::new();
        for (arg, src) in step.get("bind").and_then(Value::as_object).into_iter().flatten() {
            let v = if let Some(i) = src.get("input") {
                resolved.get(i.as_str().unwrap_or("")).cloned().unwrap_or(Value::Null)
            } else if let Some(s) = src.get("step") {
                let key = src["key"].as_str().unwrap_or("");
                steps
                    .get(s.as_str().unwrap_or(""))
                    .and_then(|r| r["result"].get(key))
                    .cloned()
                    .ok_or_else(|| FormulaError(format!("'{}'", if steps.contains_key(s.as_str().unwrap_or("")) { key } else { s.as_str().unwrap_or("") })))?
            } else {
                src.get("value").cloned().unwrap_or(Value::Null)
            };
            args.insert(arg.clone(), v);
        }
        let fnc_id = step["fnc_id"].as_str().unwrap_or("").to_string();
        let out = Box::pin(evaluate_function(db, peers, &fnc_id, &args, resolved.get("geo_id"), resolved.get("year"))).await?;
        let id = step.get("id").and_then(Value::as_str).filter(|s| !s.is_empty()).map(str::to_string).unwrap_or(fnc_id);
        steps.insert(id, out);
    }
    let mut outputs = Map::new();
    for spec in calc.get("outputs").and_then(Value::as_array).into_iter().flatten() {
        let v = steps.get(spec["step"].as_str().unwrap_or("")).and_then(|r| r["result"].get(spec["key"].as_str().unwrap_or(""))).cloned().unwrap_or(Value::Null);
        outputs.insert(spec["name"].as_str().unwrap_or("").to_string(), json!({"value": v, "unit": spec.get("unit")}));
    }
    let step_results: Map<String, Value> = steps.into_iter().map(|(k, v)| (k, v["result"].clone())).collect();
    Ok(json!({"calc_id": calc_id, "name": calc.get("name"), "inputs": resolved, "outputs": outputs, "steps": step_results,
              "disclaimer": calc.get("disclaimer")}))
}
