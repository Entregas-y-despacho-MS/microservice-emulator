import { setTimeout as delay } from 'node:timers/promises';
import { Pool } from 'pg';
import { PubSub } from '@google-cloud/pubsub';
import express from 'express';
import { v7 as uuidv7 } from 'uuid';

if (process.env.NODE_ENV === 'production') {
    throw new Error('La página publicadora es solo para desarrollo; no se inicia con NODE_ENV=production.');
}

const port = Number(process.env.ERP_PUBLISHER_UI_PORT ?? 8090);
const cloudProjectId = process.env.GROUP_H_GCP_PROJECT_ID;
const cloudTopicName = process.env.GROUP_H_GCP_TOPIC;
const emulatorHost = process.env.LOCAL_PUBSUB_EMULATOR_HOST;
const publishEnabled = process.env.GROUP_H_PUBLISH_ENABLED === 'true';
const missing = [
    ['GROUP_H_GCP_PROJECT_ID', cloudProjectId],
    ['GROUP_H_GCP_TOPIC', cloudTopicName],
    ['LOCAL_PUBSUB_EMULATOR_HOST', emulatorHost],
    ['GOOGLE_APPLICATION_CREDENTIALS', process.env.GOOGLE_APPLICATION_CREDENTIALS],
    ['DB_HOST', process.env.DB_HOST],
    ['DB_PORT', process.env.DB_PORT],
    ['DB_USER', process.env.DB_USER],
    ['DB_PASSWORD', process.env.DB_PASSWORD],
    ['DB_NAME', process.env.DB_NAME],
].filter(([, value]) => !value).map(([name]) => name);

if (!publishEnabled) missing.push('GROUP_H_PUBLISH_ENABLED=true (confirmación explícita para el tópico compartido)');
if (missing.length) throw new Error(`Falta configurar: ${missing.join(', ')}`);
if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('ERP_PUBLISHER_UI_PORT debe ser un puerto válido.');

// Compose sets PUBSUB_EMULATOR_HOST for the backend. Remove it before constructing the GCP
// publisher, then point the local copy at the emulator explicitly so the two destinations stay separate.
delete process.env.PUBSUB_EMULATOR_HOST;
const cloud = new PubSub({ projectId: cloudProjectId });
const local = new PubSub({ projectId: 'delivery-dispatch-local', apiEndpoint: emulatorHost });
const db = new Pool({
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
    database: process.env.DB_NAME,
    connectionTimeoutMillis: 5000,
    max: 3,
});
// Sin este manejador, una conexión inactiva que se corta (reinicio de la base) tumba el proceso.
db.on('error', (error) => console.error('Conexión inactiva con la base perdida:', error.message));

const TYPES = {
    marketplace: { type: 'marketplace.sales_order.confirmed', source: 'marketplace' },
    inventory: { type: 'inventory.shipment.ready', source: 'inventory' },
    procurement: { type: 'procurement.pickup.requested', source: 'procurement' },
};

const page = String.raw`<!doctype html>
<html lang="es">
<head>
  <meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Prueba de mensajes · Grupo H</title>
  <style>
    :root{font-family:Inter,-apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;color:#152a3a;background:#f1f6fa;font-synthesis:none}
    *{box-sizing:border-box}body{margin:0}.wrap{max-width:1120px;margin:0 auto;padding:36px 20px 60px}
    header{display:flex;justify-content:space-between;align-items:flex-start;gap:20px;margin-bottom:24px}
    h1{font-size:30px;margin:0 0 8px;color:#235b7a}p{line-height:1.5;color:#526979;margin:6px 0}
    .tag{background:#e1f1f8;color:#235b7a;padding:9px 13px;border-radius:999px;font-weight:700;white-space:nowrap}
    .notice{border:1px solid #e9bf75;background:#fff8e8;padding:16px 18px;border-radius:12px;margin:18px 0 24px;color:#744b09}
    .card{background:white;border:1px solid #d7e4ec;border-radius:16px;padding:22px;box-shadow:0 3px 10px #16364b0d;margin-bottom:18px}
    h2{font-size:19px;margin:0 0 6px;color:#234f6b}.grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:15px}
    label{display:grid;gap:6px;font-weight:650;font-size:14px;color:#334b5b}input,select{font:inherit;color:#172c3a;border:1px solid #c7d8e3;border-radius:9px;padding:11px 12px;min-width:0;background:#fff}
    input:focus,select:focus{outline:3px solid #b8deed;border-color:#468aaa}.wide{grid-column:1/-1}
    .actions{display:flex;justify-content:flex-end;gap:10px;margin-top:17px}button{font:inherit;font-weight:700;border:0;border-radius:9px;padding:12px 17px;cursor:pointer;background:#e58135;color:white}
    button:disabled{opacity:.55;cursor:wait}.secondary{background:#e9f2f7;color:#245875}.confirm{display:flex;align-items:flex-start;gap:10px;font-weight:500;margin-top:14px;color:#684d20}.confirm input{margin:2px 0 0;min-width:auto}
    .status{display:none;margin-top:17px;border-radius:10px;padding:14px;background:#f3f7fa;border:1px solid #dae5ec}.status.show{display:block}.status h3{margin:0 0 8px;font-size:15px}.steps{display:grid;gap:6px;font-size:14px}.ok{color:#087a55}.bad{color:#ad3e2d}.wait{color:#8a6200}pre{white-space:pre-wrap;overflow-wrap:anywhere;background:#edf3f6;padding:10px;border-radius:8px;font-size:12px}
    .small{font-size:12px;color:#697d8b}.order{max-width:420px}.row{display:flex;align-items:end;gap:10px;flex-wrap:wrap}.row button{padding:11px 13px}
    @media(max-width:700px){.wrap{padding:24px 14px}.grid{grid-template-columns:1fr}.wide{grid-column:auto}header{display:block}.tag{display:inline-block;margin-top:12px}.card{padding:17px}}
  </style>
</head>
<body><main class="wrap">
  <header><div><h1>Prueba de pedidos · Grupo H</h1><p>Publica mensajes de Marketplace, Almacén y Compras; comprueba por separado su llegada al tópico y el procesamiento local.</p></div><span class="tag">Entorno local</span></header>
  <div class="notice"><strong>Publicación real en el tópico compartido.</strong> Al enviar, se publica en Google Cloud y también se copia al emulador local para que el backend de Docker la procese. Usa datos de prueba. La clave de servicio permanece en el servidor.</div>
  <section class="card"><div class="row"><label class="order">ID compartido del pedido<input id="salesOrderId" maxlength="58" required></label><button class="secondary" id="newOrder" type="button">Nuevo ID de pedido</button></div><p class="small">Usa el mismo ID en Marketplace y Almacén. Si envías solo uno, el backend lo registra y espera el mensaje complementario para crear el despacho.</p></section>
  <form class="card" id="marketplace"><h2>1. Marketplace · Pedido confirmado</h2><p>Envía los datos del cliente y de la dirección de entrega.</p>
    <div class="grid">
      <label>Nombre del cliente<input name="name" value="Cliente de prueba" maxlength="150" required></label>
      <label>Teléfono<input name="phone" value="+59170000000" minlength="5" maxlength="30" required></label>
      <label>Correo (opcional)<input name="email" type="email" value="cliente.prueba@example.com" maxlength="150"></label>
      <label>Prioridad<select name="priority"><option value="normal">Normal</option><option value="urgent">Urgente</option></select></label>
      <label class="wide">Dirección<input name="address" value="Av. Arce 2345, La Paz" maxlength="500" required></label>
      <label class="wide">Referencia<input name="reference" value="Dirección de prueba" maxlength="500"></label>
      <label>Latitud<input name="latitude" type="number" step="0.000001" value="-16.5115" required></label>
      <label>Longitud<input name="longitude" type="number" step="0.000001" value="-68.1223" required></label>
    </div>
    <label class="confirm"><input type="checkbox" required><span>Confirmo publicar este pedido de prueba en el tópico real del Grupo H y copiarlo al backend local.</span></label>
    <div class="actions"><button type="submit">Enviar mensaje de Marketplace</button></div><div class="status" aria-live="polite"></div>
  </form>
  <form class="card" id="inventory"><h2>2. Almacén · Bultos listos</h2><p>Envía la preparación y las dimensiones/peso de los bultos del mismo pedido.</p>
    <div class="grid">
      <label>ID del almacén<input name="warehouseId" value="WH-LPZ-01" maxlength="64" required></label>
      <label>Disponible desde<input name="availableFrom" type="datetime-local" required></label>
      <label>Largo (cm)<input name="lengthCm" type="number" min="0.1" step="0.1" value="40" required></label>
      <label>Ancho (cm)<input name="widthCm" type="number" min="0.1" step="0.1" value="30" required></label>
      <label>Alto (cm)<input name="heightCm" type="number" min="0.1" step="0.1" value="25" required></label>
      <label>Peso bruto (kg)<input name="grossWeightKg" type="number" min="0.01" step="0.01" value="6.4" required></label>
      <label>Condición<select name="handlingCondition"><option value="FRAGILE">Frágil</option><option value="NONE">Ninguna</option></select></label>
      <label>Empacado físicamente<select name="physicallyPacked"><option value="true">Sí</option><option value="false">No</option></select></label>
    </div>
    <label class="confirm"><input type="checkbox" required><span>Confirmo publicar este mensaje de Almacén en el tópico real del Grupo H y copiarlo al backend local.</span></label>
    <div class="actions"><button type="submit">Enviar mensaje de Almacén</button></div><div class="status" aria-live="polite"></div>
  </form>
  <form class="card" id="procurement"><h2>3. Compras · Recojo en proveedor</h2><p>Envía una solicitud, actualización o cancelación de recojo vinculada a una orden de compra.</p>
    <div class="grid">
      <label>Acción<select name="action"><option value="requested">Solicitar recojo</option><option value="updated">Actualizar solicitud</option><option value="cancelled">Cancelar solicitud</option></select></label>
      <label>ID de orden de compra<input name="purchaseOrderId" value="PO-WEB-PRUEBA-001" maxlength="64" required></label>
      <label>ID del proveedor<input name="supplierId" value="SUP-PRUEBA-001" maxlength="64" required></label>
      <label>Nombre del proveedor<input name="supplierName" value="Proveedor de prueba S.R.L." maxlength="150" required></label>
      <label>Contacto<input name="contactName" value="Contacto de prueba" maxlength="150"></label>
      <label>Teléfono del contacto<input name="contactPhone" value="+59170000000" minlength="5" maxlength="30"></label>
      <label>Correo del contacto<input name="contactEmail" type="email" value="proveedor.prueba@example.com" maxlength="150"></label>
      <label>ID del almacén destino<input name="warehouseId" value="WH-LPZ-01" maxlength="64" required></label>
      <label class="wide">Dirección del proveedor<input name="address" value="Av. 20 de Octubre, cerca de Plaza San Pedro" maxlength="500" required></label>
      <label class="wide">Referencia<input name="reference" value="Dirección de proveedor de prueba" maxlength="500"></label>
      <label>Latitud<input name="latitude" type="number" step="0.000001" value="-16.5000" required></label>
      <label>Longitud<input name="longitude" type="number" step="0.000001" value="-68.1300" required></label>
      <label>Recojo desde<input name="startsAt" type="datetime-local" required></label>
      <label>Recojo hasta<input name="endsAt" type="datetime-local" required></label>
      <label>ID de producto<input name="productId" value="SKU-PRUEBA-001" maxlength="64" required></label>
      <label>Descripción del producto<input name="productDescription" value="Producto de prueba" maxlength="300"></label>
      <label>Cantidad<input name="quantity" type="number" min="1" step="1" value="2" required></label>
      <label>Bultos estimados<input name="packages" type="number" min="1" step="1" value="1"></label>
      <label>Peso estimado (kg)<input name="weightKg" type="number" min="0.01" step="0.01" value="6.4"></label>
      <label>Volumen estimado (m³)<input name="volumeM3" type="number" min="0.01" step="0.01" value="0.03"></label>
      <label class="wide">Condiciones especiales<input name="transportConditions" value="fragilidad" maxlength="100"></label>
      <label class="wide" data-cancel-reason hidden>Motivo de cancelación<input name="reason" value="Cancelación de prueba" maxlength="300"></label>
    </div>
    <p class="small">Este envío confirma la solicitud en el backend. No significa que el recojo ya tenga ruta o repartidor asignados.</p>
    <label class="confirm"><input type="checkbox" required><span>Confirmo publicar este evento de Compras en el tópico real del Grupo H y copiarlo al backend local.</span></label>
    <div class="actions"><button type="submit">Enviar solicitud de Compras</button></div><div class="status" aria-live="polite"></div>
  </form>
  <p class="small">La confirmación “procesado por backend” consulta el registro de entrada en la base local. En pedidos de cliente se necesitan Marketplace y Almacén; una solicitud de Compras crea su propio despacho de recojo.</p>
</main>
<script>
  const idInput=document.querySelector('#salesOrderId');
  const makeId=()=>\`SO-WEB-\${new Date().toISOString().replace(/[-:.TZ]/g,'').slice(0,14)}-\${crypto.randomUUID().slice(0,6).toUpperCase()}\`;
  idInput.value=localStorage.getItem('erp-publisher-order')||makeId();
  idInput.addEventListener('input',()=>localStorage.setItem('erp-publisher-order',idInput.value.trim()));
  document.querySelector('#newOrder').addEventListener('click',()=>{idInput.value=makeId();localStorage.setItem('erp-publisher-order',idInput.value);});
  const localDateTime=()=>{const d=new Date(Date.now()+5*60000);d.setMinutes(d.getMinutes()-d.getTimezoneOffset());return d.toISOString().slice(0,16)};
  document.querySelector('[name="availableFrom"]').value=localDateTime();
  const procurementForm=document.querySelector('#procurement');
  const purchaseOrderInput=procurementForm.elements.purchaseOrderId;
  const makePurchaseOrderId=()=>'PO-WEB-'+new Date().toISOString().replace(/[-:.TZ]/g,'').slice(0,14)+'-'+crypto.randomUUID().slice(0,6).toUpperCase();
  purchaseOrderInput.value=localStorage.getItem('erp-publisher-purchase-order')||makePurchaseOrderId();
  purchaseOrderInput.addEventListener('input',()=>localStorage.setItem('erp-publisher-purchase-order',purchaseOrderInput.value.trim()));
  const versionKey=()=>'erp-publisher-procurement-version-'+purchaseOrderInput.value.trim();
  const currentProcurementVersion=()=>Number(localStorage.getItem(versionKey())||0);
  const localDateTimeAt=hours=>{const d=new Date(Date.now()+hours*3600000);d.setMinutes(d.getMinutes()-d.getTimezoneOffset());return d.toISOString().slice(0,16)};
  procurementForm.elements.startsAt.value=localDateTimeAt(24);
  procurementForm.elements.endsAt.value=localDateTimeAt(26);
  procurementForm.elements.action.addEventListener('change',()=>{
    const action=procurementForm.elements.action.value;
    procurementForm.querySelector('[data-cancel-reason]').hidden=action!=='cancelled';
    procurementForm.querySelector('button[type="submit"]').textContent=action==='cancelled'?'Enviar cancelación de Compras':action==='updated'?'Enviar actualización de Compras':'Enviar solicitud de Compras';
  });
  const esc=(s)=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
  function show(el,result){el.classList.add('show');const state=(ok,text)=>\`<div class="\${ok?'ok':'bad'}">\${ok?'✓':'✕'} \${esc(text)}</div>\`;let steps='';
    steps+=state(result.cloud?.ok, result.cloud?.ok?\`Google Cloud aceptó el mensaje · broker \${result.cloud.messageId}\`:\`Google Cloud: \${result.cloud?.error||'sin confirmación'}\`);
    steps+=state(result.local?.ok, result.local?.ok?\`Copia aceptada por emulador · \${result.local.topic}\`:\`Emulador local: \${result.local?.error||'sin confirmación'}\`);
    const b=result.backend||{};const backendClass=b.status==='processed'?'ok':b.status==='rejected'?'bad':'wait';
    const backendText=b.status==='processed'?'Backend procesó y registró el mensaje':b.status==='rejected'?\`Backend rechazó el mensaje\${b.error?': '+b.error:''}\`:b.status==='not_sent'?'Backend no lo pudo recibir: no se publicó en el emulador':'Copia enviada; backend todavía no confirma el procesamiento';
    steps+=\`<div class="\${backendClass}">\${b.status==='processed'?'✓':b.status==='rejected'?'✕':'…'} \${esc(backendText)}</div>\`;
    if(result.dispatch){steps+=\`<div class="ok">✓ Despacho #\${esc(result.dispatch.id)} creado · estado: \${esc(result.dispatch.status)} · zona: \${esc(result.dispatch.zoneName||'sin cobertura asignada')}</div>\`}
    else if(b.status==='processed'){steps+='<div class="wait">El backend procesó el mensaje; todavía no hay un despacho asociado a esta referencia.</div>'}
    if(result.messageId)steps+=\`<div class="small">ID del mensaje: \${esc(result.messageId)} · pedido: \${esc(result.salesOrderId)}</div>\`;
    if(result.error)steps+=\`<div class="bad">\${esc(result.error)}</div>\`;
    el.innerHTML=\`<h3>Resultado del envío</h3><div class="steps">\${steps}</div>\`;
  }
  async function submit(form,event,source){event.preventDefault();if(!form.reportValidity())return;const button=form.querySelector('button[type="submit"]');const status=form.querySelector('.status');const originalText=button.textContent;button.disabled=true;button.textContent='Enviando…';status.classList.add('show');status.innerHTML='<h3>Enviando y esperando confirmación del backend…</h3>';
    const f=new FormData(form);const data={};
    if(source==='marketplace'||source==='inventory')data.salesOrderId=idInput.value.trim();
    if(source==='procurement'){
      data.purchaseOrderId=f.get('purchaseOrderId').trim();
      const action=f.get('action');const lastVersion=currentProcurementVersion();
      if(action!=='requested'&&lastVersion<1){status.textContent='Primero envía y procesa la solicitud inicial de esta orden de compra.';button.disabled=false;button.textContent=originalText;return}
      if(action==='requested'&&lastVersion>0){status.textContent='Esta orden ya tiene mensajes enviados. Cambia el ID para iniciar otra orden de prueba.';button.disabled=false;button.textContent=originalText;return}
      data.recordVersion=action==='requested'?1:lastVersion+1;
    }
    if((source==='marketplace'||source==='inventory')&&!data.salesOrderId){status.textContent='Ingresa el ID compartido del pedido.';button.disabled=false;button.textContent=originalText;return}
    if(source==='marketplace'){
      const now=new Date().toISOString();data.recordVersion=1;data.updatedAt=now;data.confirmedAt=now;
      data.recipient={name:f.get('name').trim(),phone:f.get('phone').trim()};if(f.get('email').trim())data.recipient.email=f.get('email').trim();
      data.deliveryAddress={line:f.get('address').trim()};if(f.get('reference').trim())data.deliveryAddress.reference=f.get('reference').trim();
      data.deliveryAddress.location={latitude:Number(f.get('latitude')),longitude:Number(f.get('longitude'))};data.priority=f.get('priority');
    }else if(source==='inventory'){
      const now=new Date().toISOString();data.recordVersion=1;data.updatedAt=now;data.warehouseId=f.get('warehouseId').trim();data.availableFrom=new Date(f.get('availableFrom')).toISOString();
      data.packages=[{packageId:\`\${data.salesOrderId}-PKG-1\`,lengthCm:Number(f.get('lengthCm')),widthCm:Number(f.get('widthCm')),heightCm:Number(f.get('heightCm')),grossWeightKg:Number(f.get('grossWeightKg'))}];
      if(f.get('handlingCondition')!=='NONE')data.handlingConditions=[f.get('handlingCondition')];data.evidencePolicy='hand_delivery_standard';data.physicallyPacked=f.get('physicallyPacked')==='true';
    }else{
      const now=new Date().toISOString();const action=f.get('action');data.action=action;
      if(action==='cancelled'){data.reason=f.get('reason').trim()}
      else{
        data.supplier={supplierId:f.get('supplierId').trim(),name:f.get('supplierName').trim()};
        const contact={};if(f.get('contactName').trim())contact.name=f.get('contactName').trim();if(f.get('contactPhone').trim())contact.phone=f.get('contactPhone').trim();if(f.get('contactEmail').trim())contact.email=f.get('contactEmail').trim();if(Object.keys(contact).length)data.contact=contact;
        data.pickupAddress={line:f.get('address').trim(),location:{latitude:Number(f.get('latitude')),longitude:Number(f.get('longitude'))}};if(f.get('reference').trim())data.pickupAddress.reference=f.get('reference').trim();
        data.pickupWindow={startsAt:new Date(f.get('startsAt')).toISOString(),endsAt:new Date(f.get('endsAt')).toISOString()};data.warehouseId=f.get('warehouseId').trim();
        data.products=[{productId:f.get('productId').trim(),quantity:Number(f.get('quantity'))}];if(f.get('productDescription').trim())data.products[0].description=f.get('productDescription').trim();
        data.estimates={};if(f.get('packages'))data.estimates.packages=Number(f.get('packages'));if(f.get('weightKg'))data.estimates.weightKg=Number(f.get('weightKg'));if(f.get('volumeM3'))data.estimates.volumeM3=Number(f.get('volumeM3'));if(!Object.keys(data.estimates).length)delete data.estimates;
        if(f.get('transportConditions').trim())data.transportConditions=[f.get('transportConditions').trim()];
      }
    }
    try{const response=await fetch('/api/publish',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({source,data})});const result=await response.json();if(source==='procurement'&&result.cloud?.ok&&result.backend?.status==='processed')localStorage.setItem(versionKey(),String(data.recordVersion));show(status,result)}
    catch(error){status.innerHTML=\`<h3 class="bad">No se pudo contactar al publicador: \${esc(error.message)}</h3>\`}
    finally{button.disabled=false;button.textContent=source==='procurement'?(procurementForm.elements.action.value==='cancelled'?'Enviar cancelación de Compras':procurementForm.elements.action.value==='updated'?'Enviar actualización de Compras':'Enviar solicitud de Compras'):originalText}
  }
  document.querySelector('#marketplace').addEventListener('submit',e=>void submit(e.currentTarget,e,'marketplace'));
  document.querySelector('#inventory').addEventListener('submit',e=>void submit(e.currentTarget,e,'inventory'));
  document.querySelector('#procurement').addEventListener('submit',e=>void submit(e.currentTarget,e,'procurement'));
</script></body></html>`.replaceAll('\\${', '${').replaceAll('\\`', '`');

function sendJson(response, status, payload) {
    response.set('Cache-Control', 'no-store').status(status).json(payload);
}

// Límites de los contratos de mensajes del backend. Un dato fuera de ellos se rechaza aquí, antes de publicar.
const ID_MAX = 64;
// El id de bulto es `<pedido>-PKG-1` y también está limitado a 64 caracteres.
const SALES_ORDER_ID_MAX = ID_MAX - '-PKG-1'.length;
const HANDLING_CONDITION = /^[A-Z][A-Z0-9_]{1,39}$/;
const EMAIL = /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i;

function phoneText(value, name) {
    const text = requiredText(value, name, 30);
    if (text.length < 5) throw new Error(`${name} debe tener al menos 5 caracteres.`);
    return text;
}

function emailText(value, name) {
    const text = requiredText(value, name, 150);
    if (!EMAIL.test(text)) throw new Error(`${name} no es válido.`);
    return text;
}

function messageAttributes(envelope) {
    return {
        messageId: envelope.messageId,
        type: envelope.type,
        source: envelope.source,
        schemaVersion: String(envelope.schemaVersion),
    };
}

function requiredText(value, name, max = 500) {
    if (typeof value !== 'string' || !value.trim() || value.trim().length > max) {
        throw new Error(`${name} es obligatorio y debe tener como máximo ${max} caracteres.`);
    }
    return value.trim();
}

function numberInRange(value, name, min, max) {
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new Error(`${name} está fuera del rango permitido.`);
    return parsed;
}

function buildEnvelope(source, rawData) {
    const definition = TYPES[source];
    if (!definition) throw new Error('Selecciona Marketplace, Almacén o Compras.');
    if (!rawData || typeof rawData !== 'object' || Array.isArray(rawData)) throw new Error('Datos del mensaje inválidos.');
    const entityId = source === 'procurement'
        ? requiredText(rawData.purchaseOrderId, 'ID de orden de compra', ID_MAX)
        : requiredText(rawData.salesOrderId, 'ID del pedido', SALES_ORDER_ID_MAX);
    const now = new Date().toISOString();
    let type = definition.type;
    let data;
    if (source === 'marketplace') {
        const recipient = {
            name: requiredText(rawData.recipient?.name, 'Nombre del cliente', 150),
            phone: phoneText(rawData.recipient?.phone, 'Teléfono'),
        };
        if (rawData.recipient?.email) recipient.email = emailText(rawData.recipient.email, 'Correo del cliente');
        const address = {
            line: requiredText(rawData.deliveryAddress?.line, 'Dirección', 500),
        };
        if (rawData.deliveryAddress?.reference) address.reference = requiredText(rawData.deliveryAddress.reference, 'Referencia', 500);
        address.location = {
            latitude: numberInRange(rawData.deliveryAddress?.location?.latitude, 'Latitud', -90, 90),
            longitude: numberInRange(rawData.deliveryAddress?.location?.longitude, 'Longitud', -180, 180),
        };
        const priority = rawData.priority === 'urgent' ? 'urgent' : 'normal';
        data = { salesOrderId: entityId, recordVersion: 1, updatedAt: now, confirmedAt: now, recipient, deliveryAddress: address, priority };
    } else if (source === 'inventory') {
        if (!Array.isArray(rawData.packages) || rawData.packages.length !== 1) throw new Error('Ingresa un bulto de prueba.');
        const pkg = rawData.packages[0];
        const warehouseId = requiredText(rawData.warehouseId, 'ID de almacén', ID_MAX);
        const item = {
            packageId: `${entityId}-PKG-1`,
            lengthCm: numberInRange(pkg.lengthCm, 'Largo', 0.1, 10_000),
            widthCm: numberInRange(pkg.widthCm, 'Ancho', 0.1, 10_000),
            heightCm: numberInRange(pkg.heightCm, 'Alto', 0.1, 10_000),
            grossWeightKg: numberInRange(pkg.grossWeightKg, 'Peso', 0.01, 100_000),
        };
        const availableFrom = rawData.availableFrom ? new Date(rawData.availableFrom) : new Date();
        if (Number.isNaN(availableFrom.getTime())) throw new Error('La fecha de disponibilidad no es válida.');
        data = {
            salesOrderId: entityId, recordVersion: 1, updatedAt: now, warehouseId,
            availableFrom: availableFrom.toISOString(), packages: [item],
            evidencePolicy: 'hand_delivery_standard',
            physicallyPacked: rawData.physicallyPacked === true,
        };
        if (Array.isArray(rawData.handlingConditions) && rawData.handlingConditions.length) {
            if (!rawData.handlingConditions.every((condition) => typeof condition === 'string' && HANDLING_CONDITION.test(condition))) {
                throw new Error('Cada condición de manipulación va en MAYÚSCULAS, por ejemplo FRAGILE.');
            }
            data.handlingConditions = [...new Set(rawData.handlingConditions)];
        }
    } else {
        const action = rawData.action;
        if (!['requested', 'updated', 'cancelled'].includes(action)) throw new Error('Selecciona solicitar, actualizar o cancelar.');
        const recordVersion = numberInRange(rawData.recordVersion, 'Versión del mensaje', 1, 1_000_000);
        if (!Number.isInteger(recordVersion) || (action === 'requested' && recordVersion !== 1)) throw new Error('La versión de la solicitud no es válida.');
        if (action === 'cancelled') {
            type = 'procurement.pickup.cancelled';
            data = { purchaseOrderId: entityId, recordVersion, updatedAt: now, cancelledAt: now };
            if (rawData.reason) data.reason = requiredText(rawData.reason, 'Motivo de cancelación', 300);
        } else {
            type = action === 'requested' ? 'procurement.pickup.requested' : 'procurement.pickup.updated';
            const supplier = {
                supplierId: requiredText(rawData.supplier?.supplierId, 'ID del proveedor', ID_MAX),
                name: requiredText(rawData.supplier?.name, 'Nombre del proveedor', 150),
            };
            const contact = rawData.contact;
            const pickupAddress = {
                line: requiredText(rawData.pickupAddress?.line, 'Dirección del proveedor', 500),
                location: {
                    latitude: numberInRange(rawData.pickupAddress?.location?.latitude, 'Latitud', -90, 90),
                    longitude: numberInRange(rawData.pickupAddress?.location?.longitude, 'Longitud', -180, 180),
                },
            };
            if (rawData.pickupAddress?.reference) pickupAddress.reference = requiredText(rawData.pickupAddress.reference, 'Referencia', 500);
            const pickupWindow = {
                startsAt: validDateTime(rawData.pickupWindow?.startsAt, 'Inicio del recojo'),
                endsAt: validDateTime(rawData.pickupWindow?.endsAt, 'Fin del recojo'),
            };
            if (Date.parse(pickupWindow.startsAt) <= Date.now()) throw new Error('El inicio del recojo debe estar en el futuro.');
            if (Date.parse(pickupWindow.endsAt) <= Date.parse(pickupWindow.startsAt)) throw new Error('El fin del recojo debe ser posterior al inicio.');
            if (!Array.isArray(rawData.products) || rawData.products.length !== 1) throw new Error('Ingresa un producto de prueba.');
            const product = rawData.products[0];
            const products = [{
                productId: requiredText(product.productId, 'ID del producto', ID_MAX),
                quantity: numberInRange(product.quantity, 'Cantidad', 1, 1_000_000),
            }];
            if (!Number.isInteger(products[0].quantity)) throw new Error('La cantidad debe ser un número entero.');
            if (product.description) products[0].description = requiredText(product.description, 'Descripción del producto', 300);
            data = {
                purchaseOrderId: entityId, recordVersion, updatedAt: now, supplier, pickupAddress, pickupWindow,
                warehouseId: requiredText(rawData.warehouseId, 'ID del almacén destino', ID_MAX), products,
            };
            if (action === 'requested') data.approvedAt = now;
            if (contact && (contact.name || contact.phone || contact.email)) {
                data.contact = {
                    name: requiredText(contact.name, 'Nombre del contacto', 150),
                    phone: phoneText(contact.phone, 'Teléfono del contacto'),
                };
                if (contact.email) data.contact.email = emailText(contact.email, 'Correo del contacto');
            }
            if (rawData.estimates) {
                data.estimates = {};
                if (rawData.estimates.packages !== undefined) data.estimates.packages = numberInRange(rawData.estimates.packages, 'Bultos estimados', 1, 1_000_000);
                if (data.estimates.packages !== undefined && !Number.isInteger(data.estimates.packages)) {
                    throw new Error('Los bultos estimados deben ser un número entero.');
                }
                if (rawData.estimates.weightKg !== undefined) data.estimates.weightKg = numberInRange(rawData.estimates.weightKg, 'Peso estimado', 0.01, 100_000);
                if (rawData.estimates.volumeM3 !== undefined) data.estimates.volumeM3 = numberInRange(rawData.estimates.volumeM3, 'Volumen estimado', 0.001, 1_000_000);
                if (!Object.keys(data.estimates).length) delete data.estimates;
            }
            if (Array.isArray(rawData.transportConditions) && rawData.transportConditions.length) {
                data.transportConditions = [...new Set(rawData.transportConditions.map((condition) => requiredText(condition, 'Condición de transporte', 100)))];
            }
        }
    }
    return { messageId: uuidv7(), type, schemaVersion: 1, source: definition.source, occurredAt: now, data };
}

function validDateTime(value, name) {
    const date = new Date(value);
    if (!value || Number.isNaN(date.getTime())) throw new Error(`${name} no es una fecha válida.`);
    return date.toISOString();
}

async function findBackendReceipt(messageId, referenceId) {
    const [receiptResult, dispatchResult] = await Promise.all([
        db.query('SELECT status, type, error_detail FROM inbound_messages WHERE message_id = $1', [messageId]),
        db.query(
            `SELECT d.dispatch_id AS id, s.name AS status, z.name AS zone_name
               FROM dispatches d
               JOIN dispatch_statuses s ON s.dispatch_status_id = d.dispatch_status_id
               LEFT JOIN delivery_zones z ON z.delivery_zone_id = d.delivery_zone_id
              WHERE d.source_order_ref = $1
              ORDER BY d.dispatch_id DESC LIMIT 1`,
            [referenceId],
        ),
    ]);
    const receipt = receiptResult.rows[0];
    return {
        backend: receipt ? { status: receipt.status, type: receipt.type, error: receipt.error_detail ?? undefined } : { status: 'pending' },
        dispatch: dispatchResult.rows[0] ? {
            id: dispatchResult.rows[0].id,
            status: dispatchResult.rows[0].status,
            zoneName: dispatchResult.rows[0].zone_name,
        } : null,
    };
}

async function waitForBackend(messageId, referenceId) {
    const deadline = Date.now() + 25_000;
    let state = await findBackendReceipt(messageId, referenceId);
    while (state.backend.status === 'pending' && Date.now() < deadline) {
        await delay(500);
        state = await findBackendReceipt(messageId, referenceId);
    }
    return state;
}

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '32kb', strict: true }));
app.get('/', (_request, response) => {
    response.set('Cache-Control', 'no-store').type('html').send(page);
});
app.get('/api/health', (_request, response) => {
    sendJson(response, 200, { ok: true, cloudProjectId, cloudTopicName });
});
app.post('/api/publish', async (request, response) => {
    let envelope;
    try {
        envelope = buildEnvelope(request.body?.source, request.body?.data);
    } catch (error) {
        sendJson(response, 400, { error: error instanceof Error ? error.message : 'Formulario inválido.' });
        return;
    }

    const result = {
        messageId: envelope.messageId,
        salesOrderId: envelope.data.salesOrderId ?? envelope.data.purchaseOrderId,
        recordVersion: envelope.data.recordVersion,
        cloud: { ok: false },
        local: { ok: false, topic: envelope.type },
        backend: { status: 'not_sent' },
        dispatch: null,
    };
    // El tópico compartido no permite retirar un mensaje: antes de publicar en él se comprueba que la copia
    // para el backend tenga destino (el emulador pierde sus tópicos cuando se reinicia).
    try {
        const [exists] = await local.topic(envelope.type).exists();
        if (!exists) throw new Error(`El tópico ${envelope.type} no existe en el emulador. Ejecuta pubsub-init y reinicia el backend.`);
    } catch (error) {
        result.local = { ok: false, topic: envelope.type, error: error instanceof Error ? error.message : 'El emulador local no responde.' };
        result.cloud = { ok: false, error: 'No se envió: primero tiene que estar disponible el emulador local.' };
        result.error = 'No se publicó nada, ni en Google Cloud ni en el emulador.';
        sendJson(response, 503, result);
        return;
    }

    try {
        const cloudMessageId = await cloud.topic(cloudTopicName).publishMessage({ json: envelope, attributes: messageAttributes(envelope) });
        result.cloud = { ok: true, messageId: cloudMessageId, topic: cloudTopicName };
    } catch (error) {
        result.cloud = { ok: false, error: error instanceof Error ? error.message : 'No se pudo publicar en Google Cloud.' };
        sendJson(response, 502, result);
        return;
    }

    try {
        const localMessageId = await local.topic(envelope.type).publishMessage({ json: envelope, attributes: messageAttributes(envelope) });
        result.local = { ok: true, messageId: localMessageId, topic: envelope.type };
    } catch (error) {
        result.local = { ok: false, topic: envelope.type, error: error instanceof Error ? error.message : 'No se pudo publicar en el emulador local.' };
        result.error = 'Google Cloud aceptó el mensaje, pero no se pudo publicar la copia local. No repitas a ciegas: el tópico compartido ya recibió el evento.';
        sendJson(response, 502, result);
        return;
    }

    try {
        const state = await waitForBackend(envelope.messageId, envelope.data.salesOrderId ?? envelope.data.purchaseOrderId);
        result.backend = state.backend;
        result.dispatch = state.dispatch;
        sendJson(response, state.backend.status === 'rejected' ? 422 : 200, result);
    } catch {
        result.backend = { status: 'pending' };
        result.error = 'Se publicaron ambos mensajes, pero no se pudo consultar la base local para confirmar el procesamiento.';
        sendJson(response, 200, result);
    }
});
app.use((_request, response) => sendJson(response, 404, { error: 'Ruta no encontrada.' }));
app.use((error, _request, response, _next) => {
    if (error?.type === 'entity.too.large') return sendJson(response, 413, { error: 'El formulario excede el tamaño permitido.' });
    if (error instanceof SyntaxError && 'body' in error) return sendJson(response, 400, { error: 'El cuerpo JSON no es válido.' });
    console.error('Error no controlado en microservice-emulator:', error);
    return sendJson(response, 500, { error: 'Error interno del publicador.' });
});

const server = app.listen(port, '0.0.0.0', () => {
    console.log(`microservice-emulator disponible en http://localhost:${port}`);
    console.log(`Tópico GCP compartido: ${cloudProjectId}/topics/${cloudTopicName}`);
    console.log(`Copia local hacia el emulador: ${emulatorHost}`);
});

async function shutdown() {
    await new Promise((resolve) => server.close(resolve));
    await Promise.allSettled([cloud.close(), local.close(), db.end()]);
}
process.once('SIGINT', () => void shutdown());
process.once('SIGTERM', () => void shutdown());
