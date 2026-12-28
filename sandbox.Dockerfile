FROM alpine:3.20
RUN apk add --no-cache \
    nodejs npm \
    php83 php83-cli php83-mbstring php83-curl php83-openssl php83-json php83-tokenizer composer \
    git bash
WORKDIR /workspace
