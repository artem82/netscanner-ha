#!/command/with-contenv bashio
export PORT="$(bashio::app.ingress_port)"
export NET_DATA_DIR=/data
cd /app && exec node server/ha.js
