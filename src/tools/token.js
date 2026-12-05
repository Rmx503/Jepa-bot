#!/usr/bin/env node
/** Genera secretos aleatorios para .env (npm run token). */
import { randomBytes } from 'node:crypto';

console.log('Copia estas líneas en tu .env (y guárdalas en AlexRPJ, nunca en un repo público):\n');
console.log(`API_TOKEN=${randomBytes(32).toString('base64url')}`);
console.log(`WEBHOOK_SECRET=${randomBytes(32).toString('base64url')}`);
