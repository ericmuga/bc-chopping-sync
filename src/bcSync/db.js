import sql from 'mssql';
import dotenv from 'dotenv';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config({ path: path.resolve(__dirname, '../../.env') });

for (const key of ['WMS_DB_SERVER', 'WMS_DB_USER', 'WMS_DB_PASSWORD', 'BC_DB_SERVER', 'BC_DB_USER', 'BC_DB_PASSWORD']) {
  if (!process.env[key]) throw new Error(`Missing required env var: ${key} (check .env at project root)`);
}

const wmsConfig = {
  server: process.env.WMS_DB_SERVER,
  database: process.env.WMS_DB_NAME || 'calibra',
  user: process.env.WMS_DB_USER,
  password: process.env.WMS_DB_PASSWORD,
  options: { encrypt: false, trustServerCertificate: true }
};

const bcConfig = {
  server: process.env.BC_DB_SERVER,
  database: process.env.BC_DB_NAME || 'FCL',
  user: process.env.BC_DB_USER,
  password: process.env.BC_DB_PASSWORD,
  options: { encrypt: false, trustServerCertificate: true }
};

export const connectWms = () => new sql.ConnectionPool(wmsConfig).connect();
export const connectBc = () => new sql.ConnectionPool(bcConfig).connect();
export { sql };