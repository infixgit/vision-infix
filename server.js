const express = require('express');
const cors = require('cors');
const https = require('https');
const crypto = require('crypto');

let StripeSdk = null;
try {
  StripeSdk = require('stripe');
} catch (_) {
  StripeSdk = null;
}

const app = express();
app.use(cors());

const PORT = process.env.PORT || 3000;
const otpStore = new Map();
const userAccounts = new Map();
const processedStripeEvents = new Set();

const STRIPE_SECRET_KEY = (process.env.STRIPE_SECRET_KEY || '').trim();
const STRIPE_WEBHOOK_SECRET = (process.env.STRIPE_WEBHOOK_SECRET || '').trim();
const stripeClient = StripeSdk && STRIPE_SECRET_KEY ? StripeSdk(STRIPE_SECRET_KEY) : null;

const PACK_CREDITS = {
  pack_1: 15,
  pack_2: 35,
  pack_3: 60,
  pro_unlimited: 'PRO Illimitato'
};

const PRICE_ID_TO_PLAN = {
  [(process.env.STRIPE_PRICE_PACK_1 || '').trim()]: 'pack_1',
  [(process.env.STRIPE_PRICE_PACK_2 || '').trim()]: 'pack_2',
  [(process.env.STRIPE_PRICE_PACK_3 || '').trim()]: 'pack_3',
  [(process.env.STRIPE_PRICE_PRO_UNLIMITED || '').trim()]: 'pro_unlimited'
};
delete PRICE_ID_TO_PLAN[''];

const GEMINI_MODELS = (process.env.GEMINI_MODELS || 'gemini-3.5-flash-lite')
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

const GEMINI_IMAGE_MODELS = (
  process.env.GEMINI_IMAGE_MODELS ||
  process.env.GEMINI_MODELS ||
  'gemini-2.5-flash-image'
)
  .split(',')
  .map((m) => m.trim())
  .filter(Boolean);

function normalizeEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function getOrCreateUser(email) {
  const key = normalizeEmail(email);
  if (!userAccounts.has(key)) {
    const initialCredits =
      key === 'infix@outlook.it'
        ? 'PRO Illimitato'
        : key === 'santino.simoncello@libero.it'
        ? 50
        : 2;
    userAccounts.set(key, {
      email: key,
      credits: initialCredits,
      plan: key === 'infix@outlook.it' ? 'pro_unlimited' : 'trial',
      passwordHash: null
    });
  }
  return userAccounts.get(key);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `${salt}:${derived}`;
}

function applyPlanCredits(email, planKey) {
  const key = normalizeEmail(email);
  if (!key || !key.includes('@')) return null;
  const user = getOrCreateUser(key);
  const grant = PACK_CREDITS[planKey];
  if (!grant) return user;

  if (grant === 'PRO Illimitato' || key === 'infix@outlook.it') {
    user.credits = 'PRO Illimitato';
    user.plan = 'pro_unlimited';
  } else {
    const current = typeof user.credits === 'number' ? user.credits : parseInt(user.credits, 10) || 0;
    user.credits = current + grant;
    user.plan = planKey;
  }
  return user;
}

function verifyStripeSignatureHeader(rawBodyBuffer, sigHeader, secret) {
  if (!secret || !sigHeader) return false;
  const parts = String(sigHeader).split(',');
  let timestamp = '';
  const signatures = [];
  for (const part of parts) {
    const [k, v] = part.split('=');
    if (k === 't') timestamp = v;
    if (k === 'v1' && v) signatures.push(v);
  }
  if (!timestamp || signatures.length === 0) return false;

  const signedPayload = `${timestamp}.${rawBodyBuffer.toString('utf8')}`;
  const expected = crypto.createHmac('sha256', secret).update(signedPayload, 'utf8').digest('hex');
  const expectedBuf = Buffer.from(expected, 'utf8');

  return signatures.some((sig) => {
    const sigBuf = Buffer.from(sig, 'utf8');
    return sigBuf.length === expectedBuf.length && crypto.timingSafeEqual(sigBuf, expectedBuf);
  });
}

// ==========================================
// 0. WEBHOOK STRIPE (PRIMA DI express.json())
// ==========================================
app.post('/api/webhook/stripe', express.raw({ type: 'application/json' }), async (req, res) => {
  const sig = req.headers['stripe-signature'];
  let event;

  try {
    if (stripeClient && STRIPE_WEBHOOK_SECRET) {
      event = stripeClient.webhooks.constructEvent(req.body, sig, STRIPE_WEBHOOK_SECRET);
    } else if (STRIPE_WEBHOOK_SECRET) {
      if (!verifyStripeSignatureHeader(req.body, sig, STRIPE_WEBHOOK_SECRET)) {
        console.error('[STRIPE] Firma webhook non valida');
        return res.status(400).send('Webhook signature verification failed');
      }
      event = JSON.parse(req.body.toString('utf8'));
    } else {
      event = JSON.parse(req.body.toString('utf8'));
    }
  } catch (err) {
    console.error('[STRIPE] Errore verifica webhook:', err.message);
    return res.status(400).send(`Webhook Error: ${err.message}`);
  }

  console.log(`[STRIPE] Evento ricevuto: ${event.type} (${event.id})`);

  if (processedStripeEvents.has(event.id)) {
    return res.json({ received: true, duplicate: true });
  }
  processedStripeEvents.add(event.id);

  try {
    if (event.type === 'checkout.session.completed' || event.type === 'invoice.paid') {
      const obj = event.data.object || {};
      const email = normalizeEmail(
        obj.client_reference_id ||
          obj.customer_email ||
          obj.customer_details?.email ||
          obj.metadata?.email
      );

      let planKey = obj.metadata?.plan_key || obj.metadata?.planKey || '';

      if (!planKey && stripeClient && obj.id && event.type === 'checkout.session.completed') {
        try {
          const lineItems = await stripeClient.checkout.sessions.listLineItems(obj.id, { limit: 5 });
          const priceId = lineItems?.data?.[0]?.price?.id;
          if (priceId && PRICE_ID_TO_PLAN[priceId]) {
            planKey = PRICE_ID_TO_PLAN[priceId];
          }
        } catch (liErr) {
          console.warn('[STRIPE] Impossibile leggere line_items sessione:', liErr.message);
        }
      }

      if (!planKey) {
        const amountEur = Math.round((obj.amount_total ?? obj.amount_paid ?? 0) / 100);
        if (amountEur === 60) planKey = 'pack_1';
        else if (amountEur === 110) planKey = 'pack_2';
        else if (amountEur === 150) planKey = 'pack_3';
        else if (amountEur === 49) planKey = 'pro_unlimited';
      }

      if (email && planKey) {
        const updated = applyPlanCredits(email, planKey);
        console.log(`[STRIPE] Accreditato ${planKey} a ${email} -> saldo: ${updated?.credits}`);
      } else {
        console.warn('[STRIPE] Email o piano non determinabili', { email, planKey, id: obj.id });
      }
    }

    if (event.type === 'customer.subscription.deleted') {
      const sub = event.data.object || {};
      const email = normalizeEmail(sub.metadata?.email);
      if (email && email !== 'infix@outlook.it') {
        const user = getOrCreateUser(email);
        if (user.credits === 'PRO Illimitato') {
          user.credits = 0;
          user.plan = 'expired';
        }
      }
    }

    return res.json({ received: true });
  } catch (err) {
    console.error('[STRIPE] Errore gestione evento:', err);
    return res.status(500).json({ error: 'Errore elaborazione webhook Stripe' });
  }
});

app.use(express.json({ limit: '30mb' }));

function generateOtp() {
  return Math.floor(100000 + Math.random() * 900000).toString();
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function callGeminiSingleRequest(apiKey, model, promptText, imageBase64, mimeType, timeoutMs = 18000) {
  return new Promise((resolve, reject) => {
    const parts = [];
    if (imageBase64) {
      parts.push({
        inline_data: {
          mime_type: mimeType || 'image/jpeg',
          data: imageBase64
        }
      });
    }
    parts.push({ text: promptText });

    const payload = JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        temperature: 0.4,
        maxOutputTokens: 2048
      }
    });

    const options = {
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };

    let settled = false;
    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        if (res.statusCode === 503 || res.statusCode === 429) {
          const err = new Error(`Gemini occupato (${res.statusCode}) su ${model}`);
          err.statusCode = res.statusCode;
          return reject(err);
        }

        try {
          const parsed = JSON.parse(body);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            const text = parsed?.candidates?.[0]?.content?.parts?.[0]?.text;
            if (text) {
              return resolve(text.trim());
            }
            const err = new Error('Risposta vuota o bloccata dai filtri di sicurezza di Gemini: ' + body);
            err.statusCode = 502;
            return reject(err);
          }

          const err = new Error(`Errore API Gemini (${res.statusCode}) su ${model}: ${body}`);
          err.statusCode = res.statusCode;
          return reject(err);
        } catch (parseErr) {
          const err = new Error('Errore nel parsing della risposta JSON: ' + parseErr.message);
          err.statusCode = 502;
          return reject(err);
        }
      });
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      const err = new Error(`Timeout Gemini (${timeoutMs}ms) su ${model}`);
      err.statusCode = 504;
      reject(err);
    }, timeoutMs);

    req.on('error', (netErr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const err = new Error('Errore di connessione HTTPS con Google: ' + netErr.message);
      err.statusCode = 502;
      reject(err);
    });

    req.write(payload);
    req.end();
  });
}

async function callGeminiMultimodal(apiKey, promptText, imageBase64, mimeType) {
  let lastError;

  for (const model of GEMINI_MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await callGeminiSingleRequest(apiKey, model, promptText, imageBase64, mimeType, 18000);
      } catch (err) {
        lastError = err;
        const status = err?.statusCode;
        const isTransient = status === 503 || status === 429 || status === 504;
        const isMissingModel = status === 404;

        if (!isTransient && !isMissingModel) {
          throw err;
        }

        if (isMissingModel) {
          console.warn(`Modello ${model} non disponibile (404), provo il prossimo fallback...`);
          break;
        }

        if (attempt === 0) {
          const waitMs = 600;
          console.warn(`Gemini ${model} (${status}). Nuovo tentativo tra ${waitMs}ms...`);
          await sleep(waitMs);
        } else {
          console.warn(`Gemini ${model} ancora non disponibile (${status}), passo al fallback...`);
        }
      }
    }
  }

  throw lastError || new Error('Servizio Gemini non disponibile.');
}

function callGeminiImageSingleRequest(apiKey, model, promptText, imageBase64, mimeType, timeoutMs = 45000) {
  return new Promise((resolve, reject) => {
    const parts = [];
    if (imageBase64) {
      parts.push({
        inline_data: {
          mime_type: mimeType || 'image/jpeg',
          data: imageBase64
        }
      });
    }
    parts.push({ text: promptText });

    const payload = JSON.stringify({
      contents: [{ parts }],
      generationConfig: {
        responseModalities: ['TEXT', 'IMAGE'],
        temperature: 0.4
      }
    });

    const options = {
      hostname: 'generativelanguage.googleapis.com',
      path: `/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload)
      }
    };

    let settled = false;
    const req = https.request(options, (res) => {
      let body = '';
      res.on('data', (chunk) => (body += chunk));
      res.on('end', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        if (res.statusCode === 503 || res.statusCode === 429) {
          const err = new Error(`Gemini Image occupato (${res.statusCode}) su ${model}`);
          err.statusCode = res.statusCode;
          return reject(err);
        }

        try {
          const parsed = JSON.parse(body);
          if (res.statusCode >= 200 && res.statusCode < 300) {
            const respParts = parsed?.candidates?.[0]?.content?.parts || [];
            const imgPart = respParts.find((p) => p.inlineData || p.inline_data);
            const inline = imgPart?.inlineData || imgPart?.inline_data;
            const textPart = respParts.find((p) => typeof p.text === 'string')?.text || '';

            if (inline?.data) {
              return resolve({
                model,
                imageBase64: inline.data,
                mimeType: inline.mimeType || inline.mime_type || 'image/png',
                text: textPart.trim()
              });
            }

            const err = new Error('Nessuna immagine restituita da Gemini: ' + body);
            err.statusCode = 502;
            return reject(err);
          }

          const err = new Error(`Errore API Gemini Image (${res.statusCode}) su ${model}: ${body}`);
          err.statusCode = res.statusCode;
          return reject(err);
        } catch (parseErr) {
          const err = new Error('Errore nel parsing JSON immagine: ' + parseErr.message);
          err.statusCode = 502;
          return reject(err);
        }
      });
    });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.destroy();
      const err = new Error(`Timeout Gemini Image (${timeoutMs}ms) su ${model}`);
      err.statusCode = 504;
      reject(err);
    }, timeoutMs);

    req.on('error', (netErr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const err = new Error('Errore di connessione HTTPS con Google: ' + netErr.message);
      err.statusCode = 502;
      reject(err);
    });

    req.write(payload);
    req.end();
  });
}

async function callGeminiImageEdit(apiKey, promptText, imageBase64, mimeType) {
  let lastError;

  for (const model of GEMINI_IMAGE_MODELS) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await callGeminiImageSingleRequest(apiKey, model, promptText, imageBase64, mimeType, 45000);
      } catch (err) {
        lastError = err;
        const status = err?.statusCode;
        const isTransient = status === 503 || status === 429 || status === 504;
        const isMissingModel = status === 404;

        if (!isTransient && !isMissingModel) {
          throw err;
        }

        if (isMissingModel) {
          console.warn(`Modello immagine ${model} non disponibile (404), provo il prossimo fallback...`);
          break;
        }

        if (attempt === 0) {
          const waitMs = 800;
          console.warn(`Gemini Image ${model} (${status}). Nuovo tentativo tra ${waitMs}ms...`);
          await sleep(waitMs);
        } else {
          console.warn(`Gemini Image ${model} ancora non disponibile (${status}), passo al fallback...`);
        }
      }
    }
  }

  throw lastError || new Error('Servizio immagini Gemini non disponibile.');
}

// ==========================================
// 1. ENDPOINT: INVIO OTP (via Brevo)
// ==========================================
app.post('/api/send-otp', (req, res) => {
  const email = normalizeEmail(req.body?.email);

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Indirizzo email non valido.' });
  }

  const apiKey = (process.env.BREVO_API_KEY || '').trim();
  if (!apiKey) {
    console.error('[OTP] BREVO_API_KEY mancante su Render');
    return res.status(500).json({ error: 'API Key Brevo mancante su Render.' });
  }

  const otpCode = generateOtp();

  otpStore.set(email, {
    code: otpCode,
    expiresAt: Date.now() + 10 * 60 * 1000
  });

  const senderEmail = (process.env.SENDER_EMAIL || 'infixserramenti@gmail.com').trim();
  console.log(`[OTP] Richiesta per ${email} (sender=${senderEmail})`);

  const data = JSON.stringify({
    sender: { name: 'Vision INFIX®', email: senderEmail },
    replyTo: { email: senderEmail, name: 'Vision INFIX®' },
    to: [{ email }],
    subject: 'Codice di verifica OTP - Vision INFIX®',
    htmlContent: `<div style="font-family: Arial, sans-serif; padding: 20px; color: #333;">
      <h2>Vision INFIX® - Verifica Email</h2>
      <p>Codice di sblocco richiesto per la prova gratuita:</p>
      <h1 style="color: #2e7d32; letter-spacing: 4px; font-size: 32px;">${otpCode}</h1>
      <p style="font-size: 12px; color: #666;">Il codice scade tra 10 minuti.</p>
    </div>`
  });

  const options = {
    hostname: 'api.brevo.com',
    path: '/v3/smtp/email',
    method: 'POST',
    headers: {
      accept: 'application/json',
      'api-key': apiKey,
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(data)
    }
  };

  const brevoReq = https.request(options, (brevoRes) => {
    let body = '';
    brevoRes.on('data', (chunk) => (body += chunk));
    brevoRes.on('end', () => {
      if (brevoRes.statusCode >= 200 && brevoRes.statusCode < 300) {
        console.log(`[OTP] Brevo OK (${brevoRes.statusCode}) per ${email}:`, body);
        return res.json({ success: true, message: 'OTP inviato con successo.' });
      }
      console.error(`[OTP] Brevo ERRORE (${brevoRes.statusCode}) per ${email}:`, body);
      return res.status(500).json({
        error: "Errore durante l'invio dell'email via Brevo.",
        brevoStatus: brevoRes.statusCode,
        brevoDetail: body
      });
    });
  });

  brevoReq.on('error', (netErr) => {
    console.error(`[OTP] Errore rete Brevo per ${email}:`, netErr.message);
    return res.status(500).json({ error: 'Errore interno del server.' });
  });

  brevoReq.write(data);
  brevoReq.end();
});

// ==========================================
// 2. ENDPOINT: VERIFICA OTP
// ==========================================
app.post('/api/verify-otp', (req, res) => {
  const { email, otp } = req.body;
  if (!email || !otp) return res.status(400).json({ error: 'Dati mancanti.' });

  const key = normalizeEmail(email);
  const record = otpStore.get(key);
  if (!record || Date.now() > record.expiresAt) {
    return res.status(400).json({ error: 'Codice OTP errato o scaduto.' });
  }

  if (record.code === String(otp).trim()) {
    otpStore.delete(key);
    const user = getOrCreateUser(key);
    return res.json({ success: true, message: 'Verificato con successo!', credits: user.credits, plan: user.plan });
  }
  return res.status(400).json({ error: 'Codice OTP errato.' });
});

// ==========================================
// 2B. CREDITI & RESET PASSWORD
// ==========================================
app.get('/api/user-credits', (req, res) => {
  const email = normalizeEmail(req.query.email);
  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Email non valida.' });
  }
  const user = getOrCreateUser(email);
  return res.json({ success: true, email, credits: user.credits, plan: user.plan });
});

function handleResetPassword(req, res) {
  const email = normalizeEmail(req.body?.email);
  const newPassword = String(req.body?.newPassword || req.body?.password || '');

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Email non valida.' });
  }
  if (newPassword.length < 6) {
    return res.status(400).json({ error: 'La password deve avere almeno 6 caratteri.' });
  }

  const user = getOrCreateUser(email);
  user.passwordHash = hashPassword(newPassword);
  return res.json({ success: true, message: 'Password aggiornata. Ora puoi accedere.' });
}

app.post('/api/reset-password', handleResetPassword);
app.post('/api/auth/reset-password', handleResetPassword);

// ==========================================
// 3. ENDPOINT: DOSSIER COMPARATIVO CON VISIONE REALE GEMINI AI
// ==========================================
app.post('/api/visual-generate', async (req, res) => {
  try {
    const {
      userEmail,
      category,
      finish,
      material,
      glass,
      subframe,
      shutterBox,
      userPrompt,
      openQuestion,
      imageBase64,
      mimeType
    } = req.body;

    if (!imageBase64) {
      return res.status(400).json({ error: 'Nessuna immagine fornita.' });
    }

    const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!geminiKey) {
      return res.status(500).json({ error: "GEMINI_API_KEY mancante nelle variabili d'ambiente di Render." });
    }

    let user = null;
    if (userEmail && normalizeEmail(userEmail).includes('@')) {
      user = getOrCreateUser(userEmail);
      if (user.credits !== 'PRO Illimitato' && Number(user.credits) <= 0) {
        return res.status(402).json({
          success: false,
          error: 'Crediti esauriti. Seleziona un pacchetto Stripe per continuare.',
          credits: 0
        });
      }
    }

    const promptText = `
Sei l'ingegnere e consulente tecnico-commerciale senior di Vision INFIX®, un software B2B professionale per serramentisti, rivenditori di porte, portoncini e infissi.
Osserva ATTENTAMENTE l'immagine allegata e analizza i parametri configurati dal professionista:

DATI DI CONFIGURAZIONE:
- Tipologia / Prodotto: ${category}
- Materiale / Struttura: ${material || 'Non specificato'}
- Vetro / Pannello: ${glass || 'Non specificato'}
- Gestione Posa / Controtelaio: ${subframe || 'Non applicabile'}
- Situazione Cassonetto: ${shutterBox || 'Non applicabile'}
- Finitura Estetica scelta per il "Dopo": ${finish}
- Domanda aperta o richiesta specifica dell'utente: "${openQuestion || 'Nessuna'}"
- Note di cantiere: "${userPrompt || 'Nessuna'}"

REGOLE DI ANALISI OBBLIGATORIE:
1. **Esame visivo reale della foto ("Il Prima")**: Descrivi ESATTAMENTE ciò che vedi nella foto. Se il serramento o la porta nella foto è già nuovo, recente o in ottimo stato, DILLO CHIARAMENTE senza inventare finti difetti o usura; imposta l'analisi del "Dopo" come un upgrade estetico o cromatico (cambio tinta verso ${finish}). Se invece è vecchio, descrivine i difetti reali.
2. **Valutazione critica e autonoma dei trabocchetti**: Se nella "Domanda aperta" l'utente scrive un'assurdità fisica o tecnica (es. montare una porta dentro una botte di vino piena, in una vasca idromassaggio, su pareti di nylon, in un cimitero se fuori contesto, ecc.), SMONTALA IMMEDIATAMENTE nella sezione della risposta specifica spiegando con tono autorevole perché è fisicamente o normativamente non applicabile.
3. **Calcolo Colore HEX**: All'inizio assoluto della tua risposta, inserisci una riga nel formato esatto [HEX: #xxxxxx] stimando un codice colore esadecimale che rappresenti visivamente la finitura richiesta "${finish}".
4. **Precisione normativa fiscale italiana**:
  - Per porte interne o oscuranti singoli: specifica che la sostituzione isolata è manutenzione ordinaria senza detrazione diretta, salvo inserimento in ristrutturazione straordinaria.
  - Per serramenti esterni: cita Ecobonus / Bonus Ristrutturazioni subordinato alla trasmittanza termica.
  - Per portoncini blindati/grate: cita il Bonus Sicurezza.

FORMATTAZIONE ESATTA DELL'OUTPUT:
[HEX: #575d52]
DOSSIER TECNICO & ANALISI COMPARATIVA (PRIMA vs DOPO)

🎯 CONFIGURAZIONE DI PROGETTO SCELTA:
- Tipologia: ${category}
- Materiale / Struttura: ${material || 'Non specificato'}
- Tamponamento / Vetro / Pannello: ${glass || 'Non specificato'}
- Finitura Estetica: ${finish}

🔍 1. ANALISI DELLO STATO ATTUALE (IL "PRIMA"):
[Inserisci qui l'analisi visiva reale basata sulla foto]

✨ 2. LA SOLUZIONE E I VANTAGGI DEL "DOPO":
[Inserisci qui i vantaggi tecnici ed estetici della nuova configurazione in ${finish}]

⚖️ 3. BENEFICI E NORMATIVA FISCALE DI LEGGE:
[Inquadramento fiscale corretto]

⚠️ 4. I RISCHI DEL "NON INTERVENTO":
[Rischi reali o considerazioni sull'opportunità dell'intervento]

${openQuestion && openQuestion.trim() !== '' ? `💡 RISPOSTA ALLA TUA RICHIESTA SPECIFICA:\n"${openQuestion}"\n-> [Risposta tecnica autonoma e diretta]\n\n` : ''}${userPrompt && userPrompt.trim() !== '' ? `📋 NOTE DI CANTIERE: "${userPrompt}"\n\n` : ''}🛡️ NOTA TECNICA E CLAUSOLA DI SALVAGUARDIA:
Il presente dossier costituisce un'analisi preliminare di orientamento tecnico-commerciale basata sulla documentazione fotografica fornita e sulle opzioni di configurazione selezionate. I dati e le stime hanno valore indicativo e non sostituiscono il rilievo geometrico esecutivo in cantiere.
`;

    const rawAiResponse = await callGeminiMultimodal(
      geminiKey,
      promptText,
      imageBase64,
      mimeType || 'image/jpeg'
    );

    let hexColor = '#2c5e3b';
    let cleanDossier = rawAiResponse;

    const hexMatch = rawAiResponse.match(/\[HEX:\s*(#[0-9a-fA-F]{6})\]/);
    if (hexMatch) {
      hexColor = hexMatch[1];
      cleanDossier = rawAiResponse.replace(hexMatch[0], '').trim();
    }

    if (user && user.credits !== 'PRO Illimitato') {
      user.credits = Math.max(0, Number(user.credits) - 1);
    }

    return res.json({
      success: true,
      dossier: cleanDossier,
      hexColor: hexColor,
      credits: user ? user.credits : undefined,
      message: 'Dossier generato con successo tramite Vision AI.'
    });
  } catch (error) {
    console.error('Errore critico endpoint /api/visual-generate:', error);
    const status = error?.statusCode;
    if (status === 503 || status === 429 || status === 504) {
      return res.status(503).json({
        success: false,
        error: 'Servizio IA temporaneamente saturo (503). Riprova tra qualche secondo.'
      });
    }
    return res.status(500).json({
      success: false,
      error: `Errore AI: ${error.message}`
    });
  }
});

// ==========================================
// 4. ENDPOINT: GENERAZIONE / MODIFICA IMMAGINE ("DOPO")
// ==========================================
app.post('/api/visual-image', async (req, res) => {
  try {
    const {
      category,
      finish,
      material,
      glass,
      subframe,
      shutterBox,
      userPrompt,
      openQuestion,
      imageBase64,
      mimeType,
      hexColor
    } = req.body;

    const geminiKey = (process.env.GEMINI_API_KEY || '').trim();
    if (!geminiKey) {
      return res.status(500).json({ error: "GEMINI_API_KEY mancante nelle variabili d'ambiente di Render." });
    }

    const editPrompt = `
Genera o modifica in modo fotorealistico l'immagine per mostrare il risultato "DOPO" l'intervento Vision INFIX®.
Se è presente una foto originale, mantieni invariati prospettiva, illuminazione ambientale, muri circostanti, controtelaio/cassonetto (salvo diversa indicazione) e proporzioni del vano.
Parametri configurati:
- Tipologia: ${category || 'serramento'}
- Materiale / Struttura: ${material || 'non specificato'}
- Vetro / Pannello: ${glass || 'non specificato'}
- Posa / Controtelaio: ${subframe || 'non applicabile'}
- Cassonetto: ${shutterBox || 'non applicabile'}
- Finitura estetica: ${finish || 'standard'}${hexColor ? ` (riferimento colore ${hexColor})` : ''}
- Richiesta specifica: ${openQuestion || 'nessuna'}
- Note di cantiere: ${userPrompt || 'nessuna'}
`.trim();

    const result = await callGeminiImageEdit(
      geminiKey,
      editPrompt,
      imageBase64 || null,
      mimeType || 'image/jpeg'
    );

    return res.json({
      success: true,
      model: result.model,
      mimeType: result.mimeType,
      imageBase64: result.imageBase64,
      dataUrl: `data:${result.mimeType};base64,${result.imageBase64}`,
      caption: result.text
    });
  } catch (error) {
    console.error('Errore critico endpoint /api/visual-image:', error);
    const status = error?.statusCode;
    if (status === 503 || status === 429 || status === 504) {
      return res.status(503).json({
        success: false,
        error: 'Servizio immagini IA temporaneamente saturo (503). Riprova tra qualche secondo.'
      });
    }
    return res.status(500).json({
      success: false,
      error: `Errore AI Immagini: ${error.message}`
    });
  }
});

app.get('/', (req, res) => res.json({ status: 'OK', service: 'vision-infix' }));
app.get('/health', (req, res) => res.send('OK'));
app.get('/healthz', (req, res) => res.send('OK'));

app.listen(PORT, () => {
  console.log(`Server Vision INFIX® attivo sulla porta ${PORT}`);
});
