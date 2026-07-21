from iso3166_2 import Subdivisions

# Initialize the sub-division data
iso = Subdivisions()

# Get all subdivisions for Colombia
colombia_subdivisions = iso["CO"]

# Iterate or access specific departments
for sub in colombia_subdivisions:
    print(sub) #f"Code: {sub.encode}, Name: {sub.name}, Type: {sub.type}")
