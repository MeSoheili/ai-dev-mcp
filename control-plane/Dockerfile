FROM node:20-alpine
RUN apk add --no-cache docker-cli git
WORKDIR /app
COPY package.json .
RUN npm install --omit=dev
COPY server.js .
EXPOSE 3000
CMD ["npm", "start"]
