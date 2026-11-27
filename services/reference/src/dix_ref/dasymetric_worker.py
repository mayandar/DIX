# Copyright OSSO Foundation 2026. Designed by Mario Yandar. Licensed GPL-3.0-or-later
# Description: `python -m dix_ref.dasymetric_worker` - one dasymetric estimate for the Rust Reference
# service (JSON request on stdin, JSON answer on stdout; see dasymetric.worker).

from dix_ref.dasymetric import worker

if __name__ == "__main__":
    worker()
