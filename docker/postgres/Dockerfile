FROM postgres:18

# PGDG builds PostGIS against its newest 18.x, which an older server can't load, so the server is upgraded in the same step.
# postgis/postgis images are not used: they have no arm64 build.
RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql-18 postgresql-18-postgis-3 postgresql-18-postgis-3-scripts \
  && rm -rf /var/lib/apt/lists/*
