FROM node:22-alpine
WORKDIR /app
COPY package*.json ./
RUN npm ci --omit=dev
COPY . .
ENV NODE_ENV=development PORT=3000
EXPOSE 3000
# DEMO=1 ise örnek veriyi yükleyip başlar (tekrar çalıştırmak güvenli)
CMD ["sh", "-c", "if [ \"$DEMO\" = \"1\" ]; then node scripts/demo.js; fi && node server.js"]
