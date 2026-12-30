require('dotenv').config();
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const cheerio = require('cheerio');
const cron = require('node-cron');
const mysql = require("mysql2/promise");
const https = require('https'); // Solo para ignorar el SSL roto de la página del BCV

const app = express();
const PORT = 3009;

app.use(cors());

// Agente para ignorar los errores del certificado de la página del BCV
const agent = new https.Agent({ rejectUnauthorized: false });

// ==========================================
// 1. FUNCIÓN CENTRAL PARA EXTRAER LAS TASAS DEL BCV
// ==========================================
// Códigos de tasas_cambio.divisa
const DIVISA_DOLAR = 15;
const DIVISA_EURO = 16;

function leerTasa($, id) {
  const texto = $(`#${id} .col-sm-6.col-xs-6.centrado strong`).text().trim();
  return texto ? parseFloat(texto.replace(/\./g, '').replace(',', '.')) || 0 : 0;
}

// Dólar y euro salen de la misma carga de la página. 0 = no se encontró, -1 = la página no respondió.
async function fetchTasasBCV() {
  try {
    const response = await axios.get('https://www.bcv.org.ve/', { httpsAgent: agent });
    const $ = cheerio.load(response.data);
    const tasas = { dolar: leerTasa($, 'dolar'), euro: leerTasa($, 'euro') };
    if (!tasas.dolar) console.warn('No se encontró el valor del dólar en el HTML.');
    if (!tasas.euro) console.warn('No se encontró el valor del euro en el HTML.');
    return tasas;
  } catch (error) {
    console.error('Error al scrapear las tasas del BCV:', error.message);
    return { dolar: -1, euro: -1 };
  }
}

// ==========================================
// 2. CONFIGURACIÓN Y FUNCIONES DE BASE DE DATOS
// ==========================================
const dbConfigPrincipal = {
  host: process.env.HOST,
  user: process.env.USER,
  password: process.env.PASS,
  database: process.env.DB_CONF,
  port: 3306,
};

async function getDatabaseNames(config) {
  let connection;
  try {
    connection = await mysql.createConnection(config);
    const [rows] = await connection.execute("SELECT bd FROM nomempresa");
    return rows.map((row) => row.bd);
  } catch (error) {
    console.error("Error BD Principal:", error.message);
    return [];
  } finally {
    if (connection) await connection.end();
  }
}

async function getFlowVeDatabaseNames() {
  const config = { ...dbConfigPrincipal, database: "selectra_conf_pyme" };
  let connection;
  const ve = [];
  try {
    connection = await mysql.createConnection(config);
    const [rows] = await connection.execute("SELECT bd FROM nomempresa WHERE bd <> ''");
    for (const { bd } of rows) {
      try {
        const [pg] = await connection.query("SELECT pais_id FROM ??.parametros_generales LIMIT 1", [bd]);
        if (pg.length && Number(pg[0].pais_id) === 232) ve.push(bd);
      } catch (e) { /* base sin parametros_generales */ }
    }
  } catch (error) {
    console.error("Error BD Flow:", error.message);
  } finally {
    if (connection) await connection.end();
  }
  return ve;
}

// Sólo las empresas con precios en euros (Mr Crunch) reciben su tasa sola; las que cobran en euros
// con precios en dólares siguen cargándola a mano.
async function tienePreciosEnEuros(connectionConfig) {
  let connection;
  try {
    connection = await mysql.createConnection(connectionConfig);
    const [rows] = await connection.execute(
      "SELECT 1 FROM parametros_generales WHERE moneda_secundaria = ? LIMIT 1", [DIVISA_EURO]
    );
    return rows.length > 0;
  } catch (error) {
    console.error(`[ERROR] BD ${connectionConfig.database} (euro):`, error.message);
    return false;
  } finally {
    if (connection) await connection.end();
  }
}

// Parámetros generales > Tasa automática: con "No" la empresa lleva su tasa a mano y no se le inserta.
// Las bases viejas sin esa columna la siguen recibiendo.
async function tieneTasaAutomatica(connectionConfig) {
  let connection;
  try {
    connection = await mysql.createConnection(connectionConfig);
    const [rows] = await connection.execute("SELECT tasa_automatico FROM parametros_generales LIMIT 1");
    return !rows.length || String(rows[0].tasa_automatico || '').trim().toUpperCase() !== 'NO';
  } catch (error) {
    if (error.code !== 'ER_BAD_FIELD_ERROR') console.error(`[ERROR] BD ${connectionConfig.database} (tasa automática):`, error.message);
    return true;
  } finally {
    if (connection) await connection.end();
  }
}

async function executeQuery(connectionConfig, divisa, tasa) {
  let connection;
  try {
    connection = await mysql.createConnection(connectionConfig);
    const query = `INSERT INTO tasas_cambio(divisa, fecha, tasa, tasa_inversa, monedabase) VALUES (?, NOW(), 0, ?, 14);`;
    await connection.execute(query, [divisa, tasa]);
    console.log(`[OK] Insertado en BD: ${connectionConfig.database} | Divisa: ${divisa} | Tasa: ${tasa}`);
  } catch (error) {
    console.error(`[ERROR] BD ${connectionConfig.database}:`, error.message);
  } finally {
    if (connection) await connection.end();
  }
}

// Función que agrupa la lógica de actualizar todas las BD
async function updateAllDatabases() {
  console.log('--- Iniciando Actualización de Tasas en BD ---');
  const { dolar, euro } = await fetchTasasBCV();
  
  if (dolar > 0) {
    console.log(`Tasas extraídas exitosamente: dólar ${dolar}, euro ${euro}`);
    // Empresas del ERP viejo (facturacion_ve_conf) + empresas de Venezuela en Flow (selectra_conf_pyme, pais_id 232):
    // desde el corte del 2026-12-07 las ventas de Venezuela (y la app de Mr Crunch) leen la tasa de las bases de Flow.
    const flowVe = new Set(await getFlowVeDatabaseNames());
    const databaseNames = [...new Set([...(await getDatabaseNames(dbConfigPrincipal)), ...flowVe])];

    for (const dbName of databaseNames) {
      const config = { ...dbConfigPrincipal, database: dbName };
      if (!(await tieneTasaAutomatica(config))) {
        console.log(`[OMITIDA] ${dbName}: tasa automática desactivada`);
        continue;
      }
      await executeQuery(config, DIVISA_DOLAR, dolar);
      if (euro > 0 && flowVe.has(dbName) && (await tienePreciosEnEuros(config))) {
        await executeQuery(config, DIVISA_EURO, euro);
      }
    }
    
    console.log('--- Ejecución masiva finalizada con éxito ---\n');
    return { success: true, dolar: dolar, euro: euro, message: 'Actualización exitosa' };
  } else {
    console.error("Abortado: No se pudo obtener una tasa válida del BCV.");
    return { success: false, message: 'Fallo al obtener tasa del BCV' };
  }
}

// ==========================================
// 3. ENDPOINTS DE LA API
// ==========================================

// Endpoint normal para consultar la tasa sin guardar
app.get('/api/dolar', async (req, res) => {
  const { dolar: dolarValue } = await fetchTasasBCV();
  if (dolarValue > 0) {
    return res.json({ success: true, dolar: dolarValue });
  } else {
    return res.json({ success: false, dolar: dolarValue });
  }
});

// Endpoint SECRETO para forzar la actualización de las BD manualmente y probar
app.get('/api/force-update', async (req, res) => {
  const result = await updateAllDatabases();
  res.json(result);
});

// ==========================================
// 4. CRON JOB (A LAS 00:00 HORA CARACAS)
// ==========================================
cron.schedule('0 0 * * *', () => {
  updateAllDatabases();
}, {
  timezone: 'America/Caracas',
});

// ==========================================
// 5. INICIAR EL SERVIDOR MODO HTTP
// ==========================================
app.listen(PORT, () => {
  console.log(`Servidor API iniciado correctamente en el puerto ${PORT} (Modo HTTP)`);
});

