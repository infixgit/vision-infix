const express = require('express');
const cors = require('cors');
const https = require('https');

const app = express();
app.use(cors());
app.use(express.json({ limit: '30mb' }));

const PORT = process.env.PORT || 3000;
const otpStore = new Map();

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

// Retry breve per modello + fallback rapido sul modello successivo (anche su 404)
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
  const { email } = req.body;

  if (!email || !email.includes('@')) {
    return res.status(400).json({ error: 'Indirizzo email non valido.' });
  }

  const apiKey = process.env.BREVO_API_KEY;
  if (!apiKey) {
    return res.status(500).json({ error: 'API Key Brevo mancante su Render.' });
  }

  const otpCode = generateOtp();

  otpStore.set(email.toLowerCase(), {
    code: otpCode,
    expiresAt: Date.now() + 10 * 60 * 1000
  });

  const data = JSON.stringify({
    sender: { name: 'Vision INFIX®', email: 'infixserramenti@gmail.com' },
    replyTo: { email: 'infixserramenti@gmail.com', name: 'Vision INFIX®' },
    to: [{ email: email.trim() }],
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
        return res.json({ success: true, message: 'OTP inviato con successo.' });
      }
      return res.status(500).json({ error: "Errore durante l'invio dell'email via Brevo." });
    });
  });

  brevoReq.on('error', () => {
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

  const record = otpStore.get(email.toLowerCase());
  if (!record || Date.now() > record.expiresAt) {
    return res.status(400).json({ error: 'Codice OTP errato o scaduto.' });
  }

  if (record.code === otp.trim()) {
    otpStore.delete(email.toLowerCase());
    return res.json({ success: true, message: 'Verificato con successo!' });
  }
  return res.status(400).json({ error: 'Codice OTP errato.' });
});

// ==========================================
// 3. ENDPOINT: DOSSIER COMPARATIVO CON VISIONE REALE GEMINI AI
// ==========================================
app.post('/api/visual-generate', async (req, res) => {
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
      mimeType
    } = req.body;

    if (!imageBase64) {
      return res.status(400).json({ error: 'Nessuna immagine fornita.' });
    }

    const geminiKey = process.env.GEMINI_API_KEY;
    if (!geminiKey) {
      return res.status(500).json({ error: "GEMINI_API_KEY mancante nelle variabili d'ambiente di Render." });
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

    return res.json({
      success: true,
      dossier: cleanDossier,
      hexColor: hexColor,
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

    const geminiKey = process.env.GEMINI_API_KEY;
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

app.get('/', (req, res) => res.json({ status: 'OK', service: 'vision-infix-staging' }));
app.get('/health', (req, res) => res.send('OK'));
app.get('/healthz', (req, res) => res.send('OK'));

app.listen(PORT, () => {
  console.log(`Server Vision INFIX® attivo sulla porta ${PORT}`);
});
