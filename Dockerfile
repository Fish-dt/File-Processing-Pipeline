FROM node:20-alpine
 
WORKDIR /app
 
# Install sharp native deps
RUN apk add --no-cache python3 make g++ vips-dev
 
COPY package*.json ./
RUN npm ci --omit=dev
 
COPY . .
 
EXPOSE 3000
 
CMD ["node", "src/server.js"]