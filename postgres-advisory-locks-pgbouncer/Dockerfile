# The runner: Node 24.16.0 (the same version as the host that ran the matrix) with pg 8.23.1.
FROM node:24.16.0-bookworm@sha256:8530f76a96d88820d288761f022e318970dda93d01536919fbc16076b7983e63
WORKDIR /lab
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
