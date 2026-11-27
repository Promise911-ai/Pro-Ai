FROM node:20-alpine
WORKDIR /app
COPY package*.json ./
RUN npm install --production
COPY . .
RUN mkdir -p /data/auth
ENV AUTH_DIR=/data/auth
ENV NODE_ENV=production
CMD ["node", "bot.js"]