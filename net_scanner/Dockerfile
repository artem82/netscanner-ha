FROM ghcr.io/home-assistant/base:3.24

# net-tools даёт arp (MAC-адреса), iputils — ping
RUN apk add --no-cache nodejs npm net-tools iputils

WORKDIR /app
COPY package.json ./
RUN npm install --omit=dev --no-audit --no-fund
COPY server ./server
COPY public ./public

COPY run.sh /run.sh
RUN sed -i 's/\r$//' /run.sh && chmod a+x /run.sh
CMD ["/run.sh"]
