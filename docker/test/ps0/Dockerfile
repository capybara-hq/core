FROM node:24.24.0@sha256:2d5b39aa633d9bf2eab1c6fcff0d76f19f9780a26a51b2619f7c7c65abbacb3d AS cc
COPY guard.c slot.c events.h /tmp/
RUN gcc -O2 -I/usr/local/include/node -shared -fPIC /tmp/guard.c -o /guard.node && gcc -O2 /tmp/slot.c -o /slot
FROM node:24.22.1-bookworm-slim@sha256:2dd9a4f758e173b65fee15388f7706af6fb01ef50cf7a2c0538711d67a6981ae
COPY --from=cc /slot /slot
COPY --from=cc /guard.node /app/guard.node
COPY tree/ /app/
COPY worker.mjs /app/
COPY --chown=10001:10001 ipc/ /ipc/
USER 10001:10001
ENTRYPOINT ["/slot"]
