import { onRequest } from 'firebase-functions/v2/https';
import { onCall } from 'firebase-functions/v2/https'; // ✅ Nueva importación para Gemini
import { logger } from 'firebase-functions/v2';
import { initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { parseString } from 'xml2js';
import { GoogleGenerativeAI } from "@google/generative-ai"; // ✅ Nueva importación para Gemini

initializeApp();
const db = getFirestore();

// ============================================================
// FUNCIONES AUXILIARES (Tu código original)
// ============================================================

function limpiarXML(xmlRaw) {
    if (!xmlRaw) return '';
    let xml = xmlRaw;
    
    if (xml.charCodeAt(0) === 0xFEFF) {
        xml = xml.slice(1);
    }
    
    xml = xml.replace(/^[\x00-\x09\x0B\x0C\x0E-\x1F\x7F]+/, '');
    
    if (!xml.startsWith('<?xml') && !xml.startsWith('<Invoice') && !xml.startsWith('<fe:Invoice') && !xml.startsWith('<AttachedDocument')) {
        try {
            const decoded = Buffer.from(xml, 'base64').toString('utf-8');
            if (decoded.startsWith('<?xml') || decoded.startsWith('<Invoice') || decoded.startsWith('<fe:Invoice') || decoded.startsWith('<AttachedDocument')) {
                xml = decoded;
            }
        } catch (e) {}
    }
    
    return xml;
}

function extraerXMLdeCDATA(xmlContent) {
    if (!xmlContent) return xmlContent;
    
    const cdataRegex = /<!\[CDATA\[\s*(.*?)\s*\]\]>/gs;
    const matches = [...xmlContent.matchAll(cdataRegex)];
    
    for (const match of matches) {
        const contenido = match[1];
        if (contenido.includes('<Invoice') || contenido.includes('<fe:Invoice')) {
            logger.log('XML extraído de CDATA correctamente');
            return contenido;
        }
    }
    return xmlContent;
}

function encontrarNodo(obj, posiblesNombres) {
    if (!obj || typeof obj !== 'object') return null;
    for (const nombre of posiblesNombres) {
        if (obj[nombre]) return obj[nombre];
        const key = Object.keys(obj).find(k => 
            k.toLowerCase().includes(nombre.toLowerCase()) || 
            nombre.toLowerCase().includes(k.toLowerCase())
        );
        if (key && obj[key]) return obj[key];
    }
    return null;
}

function safeText(obj, posiblesCaminos, defaultValue = '') {
    if (!obj) return defaultValue;
    for (const camino of posiblesCaminos) {
        const partes = Array.isArray(camino) ? camino : camino.split('.');
        let actual = obj;
        for (const parte of partes) {
            if (!actual || typeof actual !== 'object') {
                actual = null;
                break;
            }
            const key = Object.keys(actual).find(k => 
                k.toLowerCase().includes(parte.toLowerCase()) ||
                parte.toLowerCase().includes(k.toLowerCase())
            );
            actual = key ? actual[key] : null;
        }
        if (actual !== null && actual !== undefined && actual !== '') {
            return typeof actual === 'string' ? actual.trim() : String(actual).trim();
        }
    }
    return defaultValue;
}

function safeNumber(obj, posiblesCaminos, defaultValue = 0) {
    const texto = safeText(obj, posiblesCaminos, '');
    if (!texto) return defaultValue;
    const num = parseFloat(texto.replace(/[^0-9.,-]/g, '').replace(',', '.'));
    return isNaN(num) ? defaultValue : num;
}

// ============================================================
// DETECCIÓN AUTOMÁTICA DE TIPO (Tu código original)
// ============================================================

async function detectarTipoFacturaAutomatico(xmlContent, nitEmpresa) {
    const parseMinimo = (contenido) => {
        return new Promise((resolve, reject) => {
            parseString(contenido, {
                explicitArray: false,
                mergeAttrs: true,
                explicitRoot: false,
                normalize: true,
                trim: true,
                tagNameProcessors: [function(name) {
                    return name.split(':').pop();
                }]
            }, (err, result) => {
                if (err) reject(err);
                else resolve(result);
            });
        });
    };
    
    try {
        const result = await parseMinimo(xmlContent);
        
        let nitProveedor = '';
        let nombreProveedor = '';
        
        const supplierParty = encontrarNodo(result, ['AccountingSupplierParty', 'cac:AccountingSupplierParty']);
        const party = supplierParty ? encontrarNodo(supplierParty, ['Party', 'cac:Party']) : null;
        
        if (party) {
            nitProveedor = safeText(party, ['PartyIdentification.ID', 'ID', 'cbc:ID'], '');
            nombreProveedor = safeText(party, [
                'PartyLegalEntity.RegistrationName',
                'RegistrationName',
                'cbc:RegistrationName',
                'PartyName.Name',
                'cbc:Name'
            ], 'Proveedor Desconocido');
        }
        
        let nitCliente = '';
        const customerParty = encontrarNodo(result, ['AccountingCustomerParty', 'cac:AccountingCustomerParty']);
        const customer = customerParty ? encontrarNodo(customerParty, ['Party', 'cac:Party']) : null;
        
        if (customer) {
            nitCliente = safeText(customer, ['PartyIdentification.ID', 'ID', 'cbc:ID'], '');
        }
        
        if (nitProveedor && nitEmpresa && nitProveedor === nitEmpresa) {
            return { tipo: 'VENTA', nitProveedor, nitCliente, nombreProveedor };
        } else {
            return { tipo: 'COMPRA', nitProveedor, nitCliente, nombreProveedor };
        }
        
    } catch (error) {
        logger.error('Error en detección automática:', error);
        return { tipo: 'COMPRA', nitProveedor: '', nitCliente: '', nombreProveedor: 'Proveedor Desconocido' };
    }
}

// ============================================================
// GENERAR CONSECUTIVOS (Tu código original)
// ============================================================

async function getNextConsecutivoFirestore(userId, tipoFactura, year, month) {
    if (!userId) {
        throw new Error('Se requiere userId para generar consecutivo');
    }
    
    const docId = `${userId}_${tipoFactura}_${year}${month}`;
    const counterRef = db.collection('consecutivos').doc(docId);
    
    try {
        const result = await db.runTransaction(async (transaction) => {
            const doc = await transaction.get(counterRef);
            
            let nuevoConsecutivo;
            if (!doc.exists) {
                nuevoConsecutivo = 1;
                transaction.set(counterRef, { consecutivo: nuevoConsecutivo });
            } else {
                nuevoConsecutivo = (doc.data().consecutivo || 0) + 1;
                transaction.update(counterRef, { consecutivo: nuevoConsecutivo });
            }
            
            return nuevoConsecutivo;
        });
        
        return result;
        
    } catch (error) {
        logger.error('Error en getNextConsecutivoFirestore:', error);
        const fallback = Date.now() % 1000000;
        return fallback;
    }
}

// ============================================================
// EXTRAER DATOS DEL XML (Tu código original)
// ============================================================

async function extraerDatosXML(xmlContent, tipoFactura) {
    const parseXMLAsync = (contenido) => {
        return new Promise((resolve, reject) => {
            parseString(contenido, {
                explicitArray: false,
                mergeAttrs: true,
                explicitRoot: false,
                normalize: true,
                trim: true,
                tagNameProcessors: [function(name) {
                    return name.split(':').pop();
                }]
            }, (err, result) => {
                if (err) reject(err);
                else resolve(result);
            });
        });
    };

    const buscarInvoiceEnNodo = async (nodo, profundidad = 0) => {
        if (!nodo || typeof nodo !== 'object') return null;
        if (profundidad > 10) return null;

        const invoiceNode = encontrarNodo(nodo, ['Invoice', 'fe:Invoice', 'InvoiceType']);
        if (invoiceNode && (invoiceNode.ID || invoiceNode['cbc:ID'])) {
            return invoiceNode;
        }

        const attachedNode = encontrarNodo(nodo, ['AttachedDocument', 'cac:AttachedDocument']);
        if (attachedNode) {
            const embeddedDoc = encontrarNodo(attachedNode, ['EmbeddedDocument', 'cac:EmbeddedDocument']);
            if (embeddedDoc) {
                const binaryContent = encontrarNodo(embeddedDoc, ['EmbeddedDocumentBinaryObject', 'cbc:EmbeddedDocumentBinaryObject']);
                if (binaryContent) {
                    let contenidoBinario = typeof binaryContent === 'string' ? binaryContent : binaryContent._ || binaryContent;
                    if (contenidoBinario) {
                        try {
                            const decoded = Buffer.from(contenidoBinario, 'base64').toString('utf-8');
                            if (decoded && (decoded.includes('<Invoice') || decoded.includes('<fe:Invoice'))) {
                                const parsedResult = await parseXMLAsync(decoded);
                                const encontrado = await buscarInvoiceEnNodo(parsedResult, profundidad + 1);
                                if (encontrado) return encontrado;
                            }
                        } catch (e) {}
                    }
                }
            }

            const parentDocLine = encontrarNodo(attachedNode, ['ParentDocumentLine', 'cac:ParentDocumentLine']);
            if (parentDocLine) {
                const attachment = encontrarNodo(parentDocLine, ['Attachment', 'cac:Attachment']);
                if (attachment) {
                    const embeddedDocAttachment = encontrarNodo(attachment, ['EmbeddedDocument', 'cac:EmbeddedDocument']);
                    if (embeddedDocAttachment) {
                        const binaryContent = encontrarNodo(embeddedDocAttachment, ['EmbeddedDocumentBinaryObject', 'cbc:EmbeddedDocumentBinaryObject']);
                        if (binaryContent) {
                            let contenidoBinario = typeof binaryContent === 'string' ? binaryContent : binaryContent._ || binaryContent;
                            if (contenidoBinario) {
                                try {
                                    const decoded = Buffer.from(contenidoBinario, 'base64').toString('utf-8');
                                    if (decoded && (decoded.includes('<Invoice') || decoded.includes('<fe:Invoice'))) {
                                        const parsedResult = await parseXMLAsync(decoded);
                                        const encontrado = await buscarInvoiceEnNodo(parsedResult, profundidad + 1);
                                        if (encontrado) return encontrado;
                                    }
                                } catch (e) {}
                            }
                        }
                    }
                }
            }

            if (attachedNode.ID || attachedNode['cbc:ID']) {
                return attachedNode;
            }
        }

        for (const key of Object.keys(nodo)) {
            if (typeof nodo[key] === 'object') {
                const encontrado = await buscarInvoiceEnNodo(nodo[key], profundidad + 1);
                if (encontrado) return encontrado;
            }
        }
        return null;
    };

    try {
        const result = await parseXMLAsync(xmlContent);
        let invoice = await buscarInvoiceEnNodo(result);
        
        if (!invoice) {
            throw new Error('No se encontró estructura Invoice en el XML');
        }

        let proveedor = "", nitProveedor = "", cliente = "", nitCliente = "";

        const supplierParty = encontrarNodo(invoice, ['AccountingSupplierParty', 'cac:AccountingSupplierParty']);
        const party = supplierParty ? encontrarNodo(supplierParty, ['Party', 'cac:Party']) : null;
        const customerParty = encontrarNodo(invoice, ['AccountingCustomerParty', 'cac:AccountingCustomerParty']);
        const customer = customerParty ? encontrarNodo(customerParty, ['Party', 'cac:Party']) : null;

        if (tipoFactura === "COMPRA") {
            proveedor = safeText(party, [
                'PartyLegalEntity.RegistrationName',
                'RegistrationName',
                'cbc:RegistrationName',
                'PartyName.Name',
                'cbc:Name'
            ], 'Proveedor no identificado');
            nitProveedor = safeText(party, ['PartyIdentification.ID', 'ID', 'cbc:ID'], '');
            cliente = safeText(customer, [
                'PartyLegalEntity.RegistrationName',
                'RegistrationName',
                'cbc:RegistrationName',
                'PartyName.Name',
                'cbc:Name'
            ], '');
            nitCliente = safeText(customer, ['PartyIdentification.ID', 'ID', 'cbc:ID'], '');
        } else {
            cliente = safeText(customer, [
                'PartyLegalEntity.RegistrationName',
                'RegistrationName',
                'cbc:RegistrationName',
                'PartyName.Name',
                'cbc:Name'
            ], 'Cliente no identificado');
            nitCliente = safeText(customer, ['PartyIdentification.ID', 'ID', 'cbc:ID'], '');
            proveedor = safeText(party, [
                'PartyLegalEntity.RegistrationName',
                'RegistrationName',
                'cbc:RegistrationName',
                'PartyName.Name',
                'cbc:Name'
            ], '');
            nitProveedor = safeText(party, ['PartyIdentification.ID', 'ID', 'cbc:ID'], '');
        }

        const numeroFactura = safeText(invoice, ['ID', 'cbc:ID'], 'S/N');
        const fechaFactura = safeText(invoice, ['IssueDate', 'cbc:IssueDate'], new Date().toISOString().split('T')[0]);

        const legalTotal = encontrarNodo(invoice, ['LegalMonetaryTotal', 'cac:LegalMonetaryTotal']);
        
        const subtotalBruto = safeNumber(legalTotal, ['LineExtensionAmount', 'cbc:LineExtensionAmount']);
        const totalFactura = safeNumber(legalTotal, ['TaxInclusiveAmount', 'cbc:TaxInclusiveAmount']);
        const payableAmount = safeNumber(legalTotal, ['PayableAmount', 'cbc:PayableAmount']);
        
        const totalPagarRecibir = payableAmount > 0 ? payableAmount : totalFactura;

        const productos = [];
        const invoiceLines = encontrarNodo(invoice, ['InvoiceLine', 'cac:InvoiceLine']);
        const lineas = Array.isArray(invoiceLines) ? invoiceLines : (invoiceLines ? [invoiceLines] : []);

        for (const line of lineas) {
            const item = encontrarNodo(line, ['Item', 'cac:Item']);
            const nombre = safeText(item, ['Name', 'cbc:Name', 'Description', 'cbc:Description'], 'Producto');
            const quantity = safeNumber(line, ['InvoicedQuantity', 'cbc:InvoicedQuantity'], 1);
            const lineExtension = safeNumber(line, ['LineExtensionAmount', 'cbc:LineExtensionAmount']);
            const precioUnitario = quantity > 0 ? lineExtension / quantity : 0;

            if (lineExtension > 0 || quantity > 0) {
                productos.push({
                    nombre: nombre.substring(0, 80),
                    cantidad: quantity,
                    precioUnitario: parseFloat(precioUnitario.toFixed(2)),
                    totalLinea: parseFloat(lineExtension.toFixed(2))
                });
            }
        }

        const subtotalFinal = parseFloat(((subtotalBruto || 0)).toFixed(2));
        const facturaFinal = parseFloat(((totalFactura || 0)).toFixed(2));
        const pagarRecibirFinal = parseFloat(((totalPagarRecibir || 0)).toFixed(2));

        return {
            success: true,
            tipoFactura,
            proveedor,
            nitProveedor,
            cliente,
            nitCliente,
            fechaFactura,
            numeroFactura,
            subtotalBruto: subtotalFinal,
            totalFactura: facturaFinal,
            totalPagarRecibir: pagarRecibirFinal,
            productos,
            esAttachedDocument: false
        };

    } catch (error) {
        throw new Error('Error procesando datos del XML: ' + error.message);
    }
}

// ============================================================
// REGISTRAR EN FIRESTORE (Tu código original)
// ============================================================

async function registrarTransaccionFirestore(datosFactura, userId, nitEmpresa) {
    try {
        const transaccionRef = db.collection('transacciones');
        
        const fechaObj = new Date();
        const year = fechaObj.getFullYear();
        const month = String(fechaObj.getMonth() + 1).padStart(2, '0');
        
        const consecutivo = String(await getNextConsecutivoFirestore(userId, datosFactura.tipoFactura, year, month)).padStart(6, '0');
        const referencia = `${datosFactura.tipoFactura === "COMPRA" ? "FC" : "FV"}-${year}${month}-${consecutivo}`;
        
        const transaccionData = {
            success: true,
            tipoTransaccion: datosFactura.tipoFactura,
            referencia,
            estado: "ACTIVA",
            userId,
            nitEmpresa: nitEmpresa || '',
            fechaRegistro: new Date().toISOString(),
            numeroFactura: datosFactura.numeroFactura,
            fechaFactura: datosFactura.fechaFactura,
            proveedor: datosFactura.proveedor,
            nitProveedor: datosFactura.nitProveedor,
            cliente: datosFactura.cliente,
            nitCliente: datosFactura.nitCliente,
            subtotalBruto: datosFactura.subtotalBruto,
            totalFactura: datosFactura.totalFactura,
            totalPagarRecibir: datosFactura.totalPagarRecibir,
            productos: datosFactura.productos,
            procesadoEn: new Date().toISOString(),
            esAttachedDocument: false
        };
        
        const docRef = await transaccionRef.add(transaccionData);
        
        return {
            success: true,
            id: docRef.id,
            referencia,
            message: `Transacción de ${datosFactura.tipoFactura} registrada con referencia ${referencia}`
        };
        
    } catch (error) {
        logger.error('Error registrando transacción:', error);
        return {
            success: false,
            error: error.message
        };
    }
}

// ============================================================
// ENDPOINT PRINCIPAL (Tu código original)
// ============================================================

export const procesarXML = onRequest({ 
    cors: true, 
    timeoutSeconds: 120, 
    memory: '512MiB' 
}, async (req, res) => {
    if (req.method === 'OPTIONS') {
        res.status(204).send('');
        return;
    }

    if (req.method !== 'POST') {
        res.status(405).json({ error: 'Use POST' });
        return;
    }

    try {
        let { xmlContent, tipoFactura, userId, nitEmpresa } = req.body;

        if (typeof xmlContent !== 'string') {
            xmlContent = xmlContent ? xmlContent.toString('utf8') : '';
        }

        if (!xmlContent || xmlContent.trim() === '') {
            res.status(400).json({ error: 'XML content es requerido' });
            return;
        }

        let xmlLimpio = limpiarXML(xmlContent);
        xmlLimpio = extraerXMLdeCDATA(xmlLimpio);
        
        logger.log(`XML limpio (primeros 200 chars): ${xmlLimpio.substring(0, 200)}...`);

        if (!xmlLimpio.startsWith('<?xml') && !xmlLimpio.startsWith('<Invoice') && !xmlLimpio.startsWith('<fe:Invoice')) {
            res.status(400).json({ 
                success: false, 
                error: 'El contenido no parece ser un XML válido',
                preview: xmlLimpio.substring(0, 200)
            });
            return;
        }

        if (!userId || userId === "anonymous") {
            res.status(400).json({ error: 'userId es requerido' });
            return;
        }

        if (!nitEmpresa) {
            res.status(400).json({ error: 'nitEmpresa es requerido' });
            return;
        }

        logger.log(`Procesando XML para usuario ${userId} (NIT: ${nitEmpresa})...`);
        
        let tipo = tipoFactura;
        
        if (!tipo || tipo === "AUTO") {
            const deteccion = await detectarTipoFacturaAutomatico(xmlLimpio, nitEmpresa);
            tipo = deteccion.tipo;
            logger.log(`Tipo detectado automáticamente: ${tipo}`);
        }
        
        const datosFactura = await extraerDatosXML(xmlLimpio, tipo);
        
        if (!datosFactura.success) {
            res.status(400).json({ success: false, error: datosFactura.error });
            return;
        }
        
        const resultado = await registrarTransaccionFirestore(datosFactura, userId, nitEmpresa);
        
        res.status(200).json({
            success: true,
            message: resultado.message,
            referencia: resultado.referencia,
            datosFactura: {
                proveedor: datosFactura.proveedor,
                nitProveedor: datosFactura.nitProveedor,
                cliente: datosFactura.cliente,
                fechaFactura: datosFactura.fechaFactura,
                numeroFactura: datosFactura.numeroFactura,
                subtotalBruto: datosFactura.subtotalBruto,
                totalFactura: datosFactura.totalFactura,
                totalPagarRecibir: datosFactura.totalPagarRecibir,
                productos: datosFactura.productos
            }
        });
        
    } catch (error) {
        logger.error('Error en procesarXML:', error);
        res.status(500).json({ 
            success: false, 
            error: error.message 
        });
    }
});

// ============================================================
// HEALTH CHECK (Tu código original)
// ============================================================

export const healthCheck = onRequest({ cors: true }, (req, res) => {
    res.status(200).json({
        status: 'OK',
        service: 'Stratium Global AI - Procesador XML',
        timestamp: new Date().toISOString()
    });
});

// ============================================================
// 🔥 CEREBRO DE GEMINI PARA EL CHAT (Ventas) + BOT TELEGRAM
// ============================================================

import axios from 'axios';

const TELEGRAM_TOKEN = "9233769298:AAGYEatulFwCENCV4THH6ZsVs5oii_o33VE";

// 1. Función original de Gemini (sin cambios, genAI ahora por dentro)
export const interpretarComandoVenta = onCall({ cors: true }, async (request) => {
  const { texto, idioma } = request.data;
  
  const genAI = new GoogleGenerativeAI(process.env.GOOGLE_API_KEY);
  const model = genAI.getGenerativeModel({ model: "gemini-3.8-flash" });

  const prompt = `
    Eres un asistente contable y financiero. El usuario te dará una instrucción de venta en lenguaje natural (puede ser español o inglés).
    Tu trabajo es extraer los datos y devolver SOLO un objeto JSON válido con esta estructura exacta (sin markdown, sin texto extra):
    {
      "producto": "nombre del producto",
      "cantidad": (número entero),
      "valorTotal": (número entero, sin puntos ni comas),
      "cliente": "nombre del cliente o 'Cliente General'",
      "canal": "Mercado Libre o Plataforma Propia o Shopify",
      "tipoPago": "Contado o Crédito"
    }

    Si el usuario no menciona el valor total, pon 0. Si no menciona cliente, pon "Cliente General".
    Si no menciona canal, pon "Plataforma Propia". Si no menciona pago, pon "Contado".
    
    Instrucción del usuario: "${texto}"
  `;

  try {
    const result = await model.generateContent(prompt);
    const response = await result.response;
    let text = response.text();
    
    text = text.replace(/```json/g, "").replace(/```/g, "").trim();
    
    return { success: true, data: JSON.parse(text) };
  } catch (error) {
    console.error("Error de Gemini:", error);
    return { success: false, error: error.message };
  }
});

// ============================================================
// BOT TELEGRAM VENTAS COMPLETO (Catálogo + Carrito + Envío + Pago + Admin + Alertas)
// ============================================================
export const telegramVentas = onRequest({ cors: true }, async (req, res) => {
  try {
    const update = req.body;
    const userId = req.query.u;
    if (!userId) return res.sendStatus(200);

    const userSnap = await db.collection("usuarios").doc(userId).get();
    if (!userSnap.exists) return res.sendStatus(200);
    const cfg = userSnap.data();
    if (!cfg.telegramBotToken || cfg.botActivo === false) return res.sendStatus(200);

    const TOKEN = cfg.telegramBotToken;
    const ADMIN_ID = String(cfg.telegramAdminChatId || "");
    const DATOS_PAGO = cfg.datosPago || "Datos de pago no configurados";
    const IDIOMA = cfg.idiomaBot || "es";
    const MONEDA = cfg.moneda || "COP";

    const msg = update.message || update.callback_query?.message;
    if (!msg) return res.sendStatus(200);

    const chatId = String(msg.chat.id);
    const texto = (update.message?.text || "").trim();
    const textoLower = texto.toLowerCase();
    const callback = update.callback_query;
    const esAdmin = chatId === ADMIN_ID;
    const T = (es, en) => (IDIOMA === "en" ? en : es);

    if (callback) {
      await axios.post(`https://api.telegram.org/bot${TOKEN}/answerCallbackQuery`, {
        callback_query_id: callback.id
      });
    }

    const data = callback ? callback.data : textoLower;

    const enviarTG = async (targetChatId, text, inline_keyboard = null) => {
      const payload = { chat_id: targetChatId, text, parse_mode: "Markdown" };
      if (inline_keyboard) payload.reply_markup = { inline_keyboard };
      await axios.post(`https://api.telegram.org/bot${TOKEN}/sendMessage`, payload);
    };

    const crearPedido = async () => {
      const carritoSnap = await db.collection("carritos").doc(chatId).get();
      const items = carritoSnap.exists ? carritoSnap.data().items || [] : [];
      const clienteSnap = await db.collection("clientes").doc(chatId).get();
      const datosCliente = clienteSnap.exists ? clienteSnap.data().datos : "Sin datos";

      let total = 0;
      items.forEach(i => total += i.precio * i.cantidad);

      const pedidoRef = await db.collection("pedidos").add({
        userId,
        chatId,
        clienteDatos: datosCliente,
        items,
        total,
        moneda: MONEDA,
        estado: "PENDIENTE_PAGO",
        fecha: new Date().toISOString()
      });

      await db.collection("carritos").doc(chatId).set({ items: [], paso: "esperando_pago" }, { merge: true });

      await enviarTG(
        chatId,
        `💰 *${T("Pedido", "Order")} #${pedidoRef.id.slice(-5)}*\n${T("Total", "Total")}: $${total.toLocaleString()} ${MONEDA}\n\n${T("Transfiere a", "Pay to")}:\n${DATOS_PAGO}\n\n${T("Luego envía la foto del comprobante por aquí.", "Then send the payment receipt photo here.")}`
      );
    };

    // 1. CATÁLOGO
    if (data === "productos" || data === "/start") {
      const snap = await db.collection("inventario").where("userId", "==", userId).where("cantidad", ">", 0).get();
      let enviados = 0;

      for (const doc of snap.docs) {
        const d = doc.data();
        const pg = d.parametrosGlobales || {};
        const precio = pg.precioVentaPublico || d.precioVentaPublico || 0;
        const imagen = pg.imagenUrl || d.imagenUrl || null;
        const publicar = pg.publicarEnBot ?? d.publicarEnBot ?? true;

        if (precio > 0 && publicar) {
          enviados++;
          const botones = [
            [{ text: T("🛒 Agregar al carrito", "🛒 Add to cart"), callback_data: `add_${doc.id}` }],
            [{ text: T("🛍️ Ver carrito", "🛍️ View cart"), callback_data: "ver_carrito" }]
          ];

          if (imagen) {
            await axios.post(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, {
              chat_id: chatId,
              photo: imagen,
              caption: `*${d.producto}*\n${T("Precio", "Price")}: $${precio.toLocaleString()} ${MONEDA}`,
              parse_mode: "Markdown",
              reply_markup: { inline_keyboard: botones }
            });
          } else {
            await enviarTG(chatId, `• *${d.producto}* — $${precio.toLocaleString()} ${MONEDA}`, botones);
          }
        }
      }
      if (enviados === 0) await enviarTG(chatId, T("No hay productos publicados con precio disponible.", "No published products with price available."));
    }

    // 2. AGREGAR
    else if (data && data.startsWith("add_")) {
      const prodId = data.replace("add_", "");
      const prodSnap = await db.collection("inventario").doc(prodId).get();
      if (!prodSnap.exists) return res.sendStatus(200);

      const p = prodSnap.data();
      const pg = p.parametrosGlobales || {};
      const precio = pg.precioVentaPublico || p.precioVentaPublico || 0;
      const nombre = p.producto || "Producto";

      const carritoRef = db.collection("carritos").doc(chatId);
      const carritoSnap = await carritoRef.get();
      let carrito = carritoSnap.exists ? carritoSnap.data() : { items: [] };
      const idx = carrito.items.findIndex(i => i.id === prodId);
      if (idx >= 0) carrito.items[idx].cantidad += 1;
      else carrito.items.push({ id: prodId, nombre, precio, cantidad: 1 });

      await carritoRef.set(carrito, { merge: true });
      await enviarTG(chatId, `✅ *${nombre}* ${T("agregado al carrito.", "added to cart.")}`, [
        [{ text: T("🛍️ Ver carrito", "🛍️ View cart"), callback_data: "ver_carrito" }]
      ]);
    }

    // 3. VER CARRITO
    else if (data === "ver_carrito" || data === "carrito") {
      const snap = await db.collection("carritos").doc(chatId).get();
      const items = snap.exists ? snap.data().items || [] : [];
      if (!items.length) {
        await enviarTG(chatId, T("Tu carrito está vacío. Escribe *productos* para ver el catálogo.", "Your cart is empty. Type *productos* to view catalog."));
      } else {
        let total = 0;
        let lines = `🛒 *${T("Tu carrito", "Your cart")}:*\n\n`;
        items.forEach(i => {
          total += i.precio * i.cantidad;
          lines += `• ${i.nombre} x${i.cantidad} — $${(i.precio * i.cantidad).toLocaleString()} ${MONEDA}\n`;
        });
        lines += `\n*${T("Total", "Total")}: $${total.toLocaleString()} ${MONEDA}*`;
        await enviarTG(chatId, lines, [
          [{ text: T("📝 Registrar envío y pagar", "📝 Shipping & pay"), callback_data: "pagar" }],
          [{ text: T("🗑️ Vaciar carrito", "🗑️ Empty cart"), callback_data: "vaciar_carrito" }]
        ]);
      }
    }

    // 4. VACIAR
    else if (data === "vaciar_carrito") {
      await db.collection("carritos").doc(chatId).set({ items: [] });
      await enviarTG(chatId, T("🗑️ Carrito vaciado.", "🗑️ Cart emptied."));
    }

    // 5. PAGAR
    else if (data === "pagar") {
      const clienteSnap = await db.collection("clientes").doc(chatId).get();
      if (clienteSnap.exists && clienteSnap.data().direccion) {
        await enviarTG(chatId, `${T("📦 Usaremos tus datos guardados", "📦 We'll use your saved data")}:\n${clienteSnap.data().datos}\n\n${T("¿Confirmas?", "Confirm?")}`, [
          [{ text: T("✅ Sí, confirmar", "✅ Yes, confirm"), callback_data: "confirmar_datos" }],
          [{ text: T("✏️ Cambiar datos", "✏️ Change data"), callback_data: "pedir_datos" }]
        ]);
      } else {
        await db.collection("carritos").doc(chatId).set({ paso: "esperando_datos" }, { merge: true });
        await enviarTG(chatId, T("📝 Escribe tus datos así:\n\n*Nombre, Dirección, Teléfono*", "📝 Write your data like this:\n\n*Name, Address, Phone*"));
      }
    }

    // 6. CAMBIAR DATOS
    else if (data === "pedir_datos") {
      await db.collection("carritos").doc(chatId).set({ paso: "esperando_datos" }, { merge: true });
      await enviarTG(chatId, T("📝 Escribe tus datos así:\n\n*Nombre, Dirección, Teléfono*", "📝 Write your data like this:\n\n*Name, Address, Phone*"));
    }

    // 7. CONFIRMAR DATOS
    else if (data === "confirmar_datos") {
      await crearPedido();
    }

    // 8. RECIBIR DATOS
    else if (texto && (await db.collection("carritos").doc(chatId).get()).data()?.paso === "esperando_datos") {
      await db.collection("clientes").doc(chatId).set({
        datos: texto,
        direccion: texto,
        actualizado: new Date().toISOString()
      }, { merge: true });
      await db.collection("carritos").doc(chatId).set({ paso: "esperando_pago" }, { merge: true });
      await crearPedido();
    }

    // 9. RECIBIR COMPROBANTE Y ENVIAR BOTÓN SOLO AL ADMIN
    else if (update.message && update.message.photo) {
      const fileId = update.message.photo[update.message.photo.length - 1].file_id;
      const pedidosSnap = await db.collection("pedidos")
        .where("userId", "==", userId)
        .where("chatId", "==", chatId)
        .where("estado", "==", "PENDIENTE_PAGO")
        .orderBy("fecha", "desc")
        .limit(1).get();

      if (!pedidosSnap.empty) {
        const pedidoDoc = pedidosSnap.docs[0];
        const pedido = pedidoDoc.data();
        await pedidoDoc.ref.update({ comprobanteFileId: fileId, estado: "PAGO_REPORTADO" });
        await enviarTG(chatId, `✅ ${T("Comprobante recibido del pedido", "Receipt received for order")} #${pedidoDoc.id.slice(-5)}.`);

        if (ADMIN_ID) {
          const botonesAdmin = [
            [{ text: "✅ Confirmar pago", callback_data: `confirmar_pedido_${pedidoDoc.id}` }],
            [{ text: "❌ Rechazar", callback_data: `rechazar_pedido_${pedidoDoc.id}` }]
          ];
          await axios.post(`https://api.telegram.org/bot${TOKEN}/sendPhoto`, {
            chat_id: ADMIN_ID,
            photo: fileId,
            caption: `🔔 *${T("Nuevo pago reportado", "New payment reported")}*\n${T("Pedido", "Order")}: #${pedidoDoc.id.slice(-5)}\n${T("Cliente", "Customer")}: ${pedido.clienteDatos}\n${T("Total", "Total")}: $${pedido.total.toLocaleString()} ${MONEDA}`,
            parse_mode: "Markdown",
            reply_markup: { inline_keyboard: botonesAdmin }
          });
        }
      } else {
        await enviarTG(chatId, T("No encontré un pedido pendiente para este comprobante.", "No pending order found for this receipt."));
      }
    }

    // 10. BOTÓN CONFIRMAR PAGO (REGISTRA VENTA FINANCIERA + DESCUENTA STOCK)
    else if (data && data.startsWith("confirmar_pedido_")) {
      if (!esAdmin) {
        await enviarTG(chatId, T("⛔ Solo el vendedor puede confirmar pagos.", "⛔ Only seller can confirm payments."));
        return res.sendStatus(200);
      }

      const pedidoId = data.replace("confirmar_pedido_", "");
      const pedidoRef = db.collection("pedidos").doc(pedidoId);
      const pedidoSnap = await pedidoRef.get();
      if (!pedidoSnap.exists) return res.sendStatus(200);

      const pedido = pedidoSnap.data();
      const productosDetalle = [];
      let totalVenta = 0;
      let totalCosto = 0;

      for (const item of pedido.items || []) {
        const prodRef = db.collection("inventario").doc(item.id);
        const prodSnap = await prodRef.get();
        let costoUnit = 0;
        let stockRestante = 0;

        if (prodSnap.exists) {
          const pd = prodSnap.data();
          costoUnit = pd.costoUnitario || pd.costoProduccion || 0;
          const stockActual = pd.cantidad || 0;
          stockRestante = Math.max(0, stockActual - item.cantidad);
          await prodRef.update({ cantidad: stockRestante });
        }

        const totalLinea = item.precio * item.cantidad;
        const costoLinea = costoUnit * item.cantidad;
        totalVenta += totalLinea;
        totalCosto += costoLinea;

        productosDetalle.push({
          nombre: item.nombre,
          cantidad: item.cantidad,
          precioUnitario: item.precio,
          totalLinea,
          costoUnitario: costoUnit,
          costoTotalLinea: costoLinea,
          utilidadLinea: totalLinea - costoLinea,
          stockRestante
        });
      }

      const utilidadTotal = totalVenta - totalCosto;
      const margenPorcentaje = totalVenta > 0 ? (utilidadTotal / totalVenta) * 100 : 0;
      const fechaHoy = new Date().toISOString().split("T")[0];
      const referencia = `TG-${pedidoId.slice(-5).toUpperCase()}`;

      // REGISTRAR LA VENTA EN STRATIUM (transacciones)
      const transaccionRef = await db.collection("transacciones").add({
        success: true,
        tipoTransaccion: "VENTA",
        estado: "ACTIVA",
        origen: "BOT_TELEGRAM",
        referencia,
        pedidoId,
        userId,
        nitEmpresa: cfg.nit || "",
        fechaRegistro: new Date().toISOString(),
        fechaFactura: fechaHoy,
        numeroFactura: referencia,
        cliente: pedido.clienteDatos || "Cliente Telegram",
        nitCliente: "",
        proveedor: "",
        nitProveedor: "",
        subtotalBruto: totalVenta,
        totalFactura: totalVenta,
        totalPagarRecibir: totalVenta,
        costoTotalVenta: totalCosto,
        utilidadBruta: utilidadTotal,
        margenPorcentaje: Number(margenPorcentaje.toFixed(2)),
        canal: "Telegram",
        moneda: MONEDA,
        productos: productosDetalle,
        procesadoEn: new Date().toISOString(),
        esAttachedDocument: false
      });

      // Registrar también en registros para que los reportes diarios lo detecten
      await db.collection("registros").add({
  userId,
  tipo: "ingreso",
  origen: "TELEGRAM",
  referencia,
  pedidoId,
  monto: totalVenta,
  valor: totalVenta,
  costo: totalCosto,
  utilidad: utilidadTotal,
  margen: Number(margenPorcentaje.toFixed(2)),
  cliente: pedido.clienteDatos || "Cliente Telegram",
  fecha: new Date(),
  moneda: MONEDA
});

      await pedidoRef.update({
        estado: "PAGADO",
        transaccionId: transaccionRef.id,
        referencia,
        utilidad: utilidadTotal,
        margen: Number(margenPorcentaje.toFixed(2))
      });

      // MENSAJE DE DEMOSTRACIÓN AL VENDEDOR
      let despacho = `✅ *${T("VENTA REGISTRADA EN STRATIUM", "SALE RECORDED IN STRATIUM")}*\n`;
      despacho += `Ref: *${referencia}* (Pedido #${pedidoId.slice(-5)})\n`;
      despacho += `👤 ${T("Cliente", "Customer")}: ${pedido.clienteDatos || "N/A"}\n\n`;
      productosDetalle.forEach(p => {
        despacho += `• ${p.nombre} x${p.cantidad}: Venta $${p.totalLinea.toLocaleString()} | Costo $${p.costoTotalLinea.toLocaleString()} | Utilidad $${p.utilidadLinea.toLocaleString()} | Stock restante: ${p.stockRestante}\n`;
      });
      despacho += `\n💰 Ingreso total: $${totalVenta.toLocaleString()} ${MONEDA}`;
      despacho += `\n📦 Costo total: $${totalCosto.toLocaleString()} ${MONEDA}`;
      despacho += `\n📈 Utilidad: $${utilidadTotal.toLocaleString()} ${MONEDA} (${margenPorcentaje.toFixed(2)}%)`;
      despacho += `\n🚚 *${T("Despachar a", "Ship to")}:* ${pedido.clienteDatos || "N/A"}`;

      await enviarTG(chatId, despacho);

      if (pedido.chatId) {
        await enviarTG(
          pedido.chatId,
          `🎉 ${T("¡Pago confirmado! Tu pedido", "Payment confirmed! Your order")} #${pedidoId.slice(-5)} (${referencia}) ${T("fue registrado y será despachado.", "was recorded and will be shipped.")}`
        );
      }
    }

    // 11. BOTÓN RECHAZAR
    else if (data && data.startsWith("rechazar_pedido_")) {
      if (!esAdmin) {
        await enviarTG(chatId, T("⛔ Solo el vendedor puede rechazar pagos.", "⛔ Only seller can reject payments."));
        return res.sendStatus(200);
      }

      const pedidoId = data.replace("rechazar_pedido_", "");
      const pedidoRef = db.collection("pedidos").doc(pedidoId);
      const pedidoSnap = await pedidoRef.get();
      if (!pedidoSnap.exists) return res.sendStatus(200);

      const pedido = pedidoSnap.data();
      await pedidoRef.update({ estado: "RECHAZADO" });
      await enviarTG(chatId, `❌ ${T("Pedido", "Order")} #${pedidoId.slice(-5)} ${T("rechazado.", "rejected.")}`);

      if (pedido.chatId) {
        await enviarTG(
          pedido.chatId,
          `❌ ${T("El pago de tu pedido", "The payment for your order")} #${pedidoId.slice(-5)} ${T("fue rechazado. Contacta al vendedor.", "was rejected. Contact the seller.")}`
        );
      }
    }

    // 12. ADMIN TEXTO (inventario / alertas)
    else if (esAdmin && textoLower === "inventario") {
      const snap = await db.collection("inventario").where("userId", "==", userId).get();
      let msgInv = `📦 *${T("Inventario", "Inventory")}:*\n\n`;
      snap.forEach(doc => {
        const d = doc.data();
        msgInv += `• ${d.producto} | Stock: ${d.cantidad} | ${T("Costo", "Cost")}: $${(d.costoProduccion || d.costoUnitario || 0).toLocaleString()} ${MONEDA}\n`;
      });
      await enviarTG(chatId, msgInv);
    }

    else if (esAdmin && textoLower === "alertas") {
      const snap = await db.collection("inventario").where("userId", "==", userId).get();
      const ahora = new Date();
      let alertas = `🚨 *${T("Alertas de rotación", "Rotation alerts")}:*\n\n`;
      snap.forEach(doc => {
        const d = doc.data();
        const ingreso = d.fechaIngreso ? new Date(d.fechaIngreso) : null;
        const dias = ingreso ? Math.floor((ahora - ingreso) / (1000 * 60 * 60 * 24)) : 0;
        const m = d.metadata || {};
        if (d.cantidad > 0 && dias >= 30) {
          const fase = dias >= 90 ? m.precioFase90_10 : dias >= 60 ? m.precioFase60_30 : m.precioFase30_40;
          alertas += `• ${d.producto}: ${dias} ${T("días sin rotar. Precio sugerido", "days idle. Suggested price")}: $${(fase || 0).toLocaleString()} ${MONEDA}\n`;
        }
      });
      await enviarTG(chatId, alertas.includes("\n•") ? alertas : T("Sin alertas críticas.", "No critical alerts."));
    }

    else {
      if (!esAdmin && (textoLower === "inventario" || textoLower === "alertas" || textoLower.startsWith("/confirmar"))) {
        await enviarTG(chatId, T("⛔ No tienes permiso para usar ese comando.", "⛔ You don't have permission."));
      } else if (textoLower !== "productos") {
        await enviarTG(chatId, T("Escribe *productos* para ver el catálogo.", "Type *productos* to view catalog."));
      }
    }

    res.sendStatus(200);
  } catch (error) {
    logger.error("Error en telegramVentas:", error);
    res.status(500).send(error.message);
  }
});










