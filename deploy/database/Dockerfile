ARG MTL_IMAGE
FROM ${MTL_IMAGE} AS app
FROM postgres:18.7-bookworm AS worker
RUN apt-get update && apt-get install -y --no-install-recommends python3 awscli ca-certificates \
    && rm -rf /var/lib/apt/lists/* \
    && mkdir /work /state && chown postgres:postgres /work /state
COPY --from=app /usr/local/bin/mtl-audit /usr/local/bin/mtl-audit
COPY deploy/database/backup.py /opt/mtl/backup.py
USER postgres
WORKDIR /work
ENTRYPOINT ["python3", "/opt/mtl/backup.py"]

# Isolated acceptance target: real PostgreSQL 18, application write, least-
# privilege dump and audit-verified restore. It has no cloud configuration.
FROM worker AS verify
COPY --from=app /usr/local/bin/mtl-service /usr/local/bin/mtl-service
COPY deploy/database/ /opt/mtl/deploy/database/
COPY service/migrations/pg/ /opt/mtl/service/migrations/pg/
ENTRYPOINT ["python3", "/opt/mtl/deploy/database/verify_local.py"]

FROM worker AS runtime
