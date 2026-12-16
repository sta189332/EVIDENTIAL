FROM node:24-alpine
RUN apk add --no-cache python3 qpdf poppler-utils tesseract-ocr tesseract-ocr-data-eng
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts
COPY server.mjs citations.mjs review-settings.mjs billing.mjs paystack.mjs ./
COPY workspace-sessions.mjs reference-input.mjs reference-checker.mjs ./
COPY evidence.mjs ./
COPY ajr.mjs ajr-domain.mjs ajr-drafting.mjs ajr-prompt.mjs ajr-export.mjs ajr-documents.mjs ajr-sources.ts ./
COPY metadata-verifier/*.ts ./metadata-verifier/
COPY citation-assets ./citation-assets
COPY public ./public
COPY scripts ./scripts
EXPOSE 3000
CMD ["node", "server.mjs"]
