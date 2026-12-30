// Database di preset visivi professionali per ogni categoria del catalogo Visual INFIX®
const CATALOGO_PRESET_VISIVI = {
  "serramento": {
    prima: "https://images.unsplash.com/photo-1513694203232-719a280e022f?auto=format&fit=crop&w=800&q=80",
    dopo: "https://images.unsplash.com/photo-1600585154340-be6161a56a0c?auto=format&fit=crop&w=800&q=80",
    nota: "La configurazione del serramento in finitura scelta illumina gli spazi interni, migliora drasticamente il comfort visivo e dona un'eleganza pulita e moderna alla facciata."
  },
  "porta interna": {
    prima: "https://images.unsplash.com/photo-1541123437800-1bb1317badc2?auto=format&fit=crop&w=800&q=80",
    dopo: "https://images.unsplash.com/photo-1618221195710-dd6b41faaea6?auto=format&fit=crop&w=800&q=80",
    nota: "La scelta della porta si integra perfettamente con i volumi interni, esaltando la continuità dello spazio e la percezione di design ricercato."
  },
  "portoncino": {
    prima: "https://images.unsplash.com/photo-1512917774080-9991f1c4c750?auto=format&fit=crop&w=800&q=80",
    dopo: "https://images.unsplash.com/photo-1600607687939-ce8a6c25118c?auto=format&fit=crop&w=800&q=80",
    nota: "Il nuovo ingresso unisce massima sicurezza e un biglietto da visita estetico di assoluto prestigio per l'immobile."
  },
  "sezionale": {
    prima: "https://images.unsplash.com/photo-1590381105924-c72589b9ef3f?auto=format&fit=crop&w=800&q=80",
    dopo: "https://images.unsplash.com/photo-1600566753376-12c8ab7fb75b?auto=format&fit=crop&w=800&q=80",
    nota: "La scelta del portone dona un colpo d'occhio eccezionale: riflette la luce naturale, esalta la percezione di grandezza e ordine del garage e conferisce un aspetto immediatamente contemporaneo."
  },
  "oscurante": {
    prima: "https://images.unsplash.com/photo-1513694203232-719a280e022f?auto=format&fit=crop&w=800&q=80",
    dopo: "https://images.unsplash.com/photo-1600585154526-990dced4db0d?auto=format&fit=crop&w=800&q=80",
    nota: "L'installazione degli oscuranti protegge con stile l'immobile, creando un perfetto equilibrio visivo e di design sulla facciata esterna."
  },
  "default": {
    prima: "https://images.unsplash.com/photo-1513694203232-719a280e022f?auto=format&fit=crop&w=800&q=80",
    dopo: "https://images.unsplash.com/photo-1600585154340-be6161a56a0c?auto=format&fit=crop&w=800&q=80",
    nota: "L'inserimento del prodotto selezionato valorizza l'immobile, ottimizzando l'estetica complessiva e conferendo un impatto visivo di altissimo pregio."
  }
};

// Configurazione Profili e Crediti
const USERS_DB = {
  "infix@outlook.it": { role: "PRO", credits: 999999 },
  "santino.simoncello@libero.it": { role: "STANDARD", credits: 50 }
};

let currentUserEmail = localStorage.getItem('visual_infix_user') || '';

const STAGING_API_BASE = 'https://vision-infix-staging.onrender.com';

function checkUserAccess() {
  if (!currentUserEmail || !USERS_DB[currentUserEmail]) {
    const email = prompt("Inserisci la tua email autorizzata per Visual INFIX®:");
    if (email && USERS_DB[email.trim().toLowerCase()]) {
      currentUserEmail = email.trim().toLowerCase();
      localStorage.setItem('visual_infix_user', currentUserEmail);
    } else {
      alert("Email non riconosciuta o non autorizzata.");
      return checkUserAccess();
    }
  }
  updateCreditsUI();
}

function updateCreditsUI() {
  const user = USERS_DB[currentUserEmail];
  const display = document.getElementById('creditsDisplay');
  if (user && display) {
    if (user.role === "PRO") {
      display.innerText = `Profilo PRO (${currentUserEmail}) - Crediti: Illimitati 🚀`;
    } else {
      display.innerText = `Utente: ${currentUserEmail} - Crediti rimasti: ${user.credits}`;
    }
  }
  const generateBtn = document.getElementById('generateBtn');
  const stripePaywall = document.getElementById('stripePaywall');
  if (generateBtn) generateBtn.style.display = 'block';
  if (stripePaywall) stripePaywall.style.display = 'none';
}

function readFileAsBase64(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const match = result.match(/^data:([^;]+);base64,(.+)$/);
      if (!match) return reject(new Error('Formato immagine non valido.'));
      resolve({ mimeType: match[1], imageBase64: match[2], dataUrl: result });
    };
    reader.onerror = () => reject(new Error('Impossibile leggere il file immagine.'));
    reader.readAsDataURL(file);
  });
}

function getFormValue(form, selector, fallbackIndex) {
  const el = form.querySelector(selector) || form.querySelectorAll('input, select, textarea')[fallbackIndex];
  return el ? String(el.value || '').trim() : '';
}

async function postJson(url, payload, timeoutMs = 65000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: controller.signal
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) {
      const err = new Error(data.error || `Errore HTTP ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return data;
  } finally {
    clearTimeout(timer);
  }
}

document.getElementById('visualForm').addEventListener('submit', async function (e) {
  e.preventDefault();

  const user = USERS_DB[currentUserEmail];
  if (!user) return checkUserAccess();

  if (user.role !== 'PRO' && user.credits <= 0) {
    alert('Hai esaurito i crediti disponibili.');
    const generateBtn = document.getElementById('generateBtn');
    const stripePaywall = document.getElementById('stripePaywall');
    if (generateBtn) generateBtn.style.display = 'none';
    if (stripePaywall) stripePaywall.style.display = 'block';
    return;
  }

  const form = e.currentTarget;
  const categoryText = getFormValue(form, 'select[name="category"]', 0).toLowerCase();

  let presetKey = 'default';
  if (categoryText.includes('finestra') || categoryText.includes('scorrevole') || categoryText.includes('serramento')) {
    presetKey = 'serramento';
  } else if (categoryText.includes('porta interna') || categoryText.includes('filomuro') || categoryText.includes('pantografata')) {
    presetKey = 'porta interna';
  } else if (categoryText.includes('portoncino') || categoryText.includes('blindato')) {
    presetKey = 'portoncino';
  } else if (categoryText.includes('sezionale') || categoryText.includes('basculante')) {
    presetKey = 'sezionale';
  } else if (categoryText.includes('persiana') || categoryText.includes('scuro') || categoryText.includes('antone') || categoryText.includes('tapparella')) {
    presetKey = 'oscurante';
  }
  const preset = CATALOGO_PRESET_VISIVI[presetKey];

  const payload = {
    category: getFormValue(form, 'select[name="category"]', 0) || presetKey,
    material: getFormValue(form, '[name="material"]', 1),
    glass: getFormValue(form, '[name="glass"]', 2),
    subframe: getFormValue(form, '[name="subframe"]', 3),
    shutterBox: getFormValue(form, '[name="shutterBox"]', 4),
    finish: getFormValue(form, '[name="finish"]', 5) || 'Standard',
    openQuestion: getFormValue(form, '[name="openQuestion"]', 6),
    userPrompt: getFormValue(form, '[name="userPrompt"]', 7),
    imageBase64: null,
    mimeType: 'image/jpeg'
  };

  const fileInput = form.querySelector('input[type="file"]');
  let uploadedDataUrl = '';
  if (fileInput && fileInput.files && fileInput.files[0]) {
    try {
      const encoded = await readFileAsBase64(fileInput.files[0]);
      payload.imageBase64 = encoded.imageBase64;
      payload.mimeType = encoded.mimeType;
      uploadedDataUrl = encoded.dataUrl;
    } catch (err) {
      alert(err.message);
      return;
    }
  }

  const generateBtn = document.getElementById('generateBtn');
  const prevBtnText = generateBtn.innerText;
  generateBtn.innerText = 'Generazione dossier e render AI in corso...';
  generateBtn.disabled = true;

  try {
    // 1. Dossier + HEX colore (solo se c'è una foto caricata)
    let dossierText = '';
    let hexColor = '#2c5e3b';
    if (payload.imageBase64) {
      const dossierRes = await postJson(`${STAGING_API_BASE}/api/visual-generate`, payload, 35000);
      dossierText = dossierRes.dossier || '';
      hexColor = dossierRes.hexColor || hexColor;
    }

    // 2. Generazione / modifica immagine "Dopo" dedicata
    let afterSrc = preset.dopo;
    let imageModelUsed = 'preset';
    try {
      const imageRes = await postJson(
        `${STAGING_API_BASE}/api/visual-image`,
        { ...payload, hexColor },
        65000
      );
      if (imageRes.dataUrl) {
        afterSrc = imageRes.dataUrl;
        imageModelUsed = imageRes.model || 'gemini-image';
      } else if (imageRes.imageBase64) {
        afterSrc = `data:${imageRes.mimeType || 'image/png'};base64,${imageRes.imageBase64}`;
        imageModelUsed = imageRes.model || 'gemini-image';
      }
    } catch (imgErr) {
      console.warn('Fallback su preset immagine dopo errore /api/visual-image:', imgErr);
    }

    const beforeImage = document.getElementById('beforeImage') || document.getElementById('img-prima');
    const afterImage = document.getElementById('afterImage') || document.getElementById('img-dopo');

    if (beforeImage) beforeImage.src = uploadedDataUrl || preset.prima;
    if (afterImage) {
      afterImage.src = afterSrc;
      afterImage.style.filter = 'none';
    }

    let boxNota = document.getElementById('box-nota-stile');
    if (!boxNota && afterImage) {
      boxNota = document.createElement('div');
      boxNota.id = 'box-nota-stile';
      afterImage.parentNode.appendChild(boxNota);
    }
    if (boxNota) {
      boxNota.innerHTML = `
        <div style="background: #f4f6f4; border-left: 4px solid ${hexColor}; padding: 15px; margin-top: 15px; border-radius: 4px; text-align: left;">
          <strong style="color: #2e7d32; display: block; margin-bottom: 5px;">Consulenza di Stile Visual INFIX® (${imageModelUsed}):</strong>
          <p style="margin: 0 0 8px 0; font-style: italic; color: #444; font-size: 14px;">"${preset.nota}"</p>
          ${dossierText ? `<pre style="white-space: pre-wrap; margin: 0; font-size: 12px; color: #222;">${dossierText}</pre>` : ''}
        </div>
      `;
    }

    if (user.role !== 'PRO') {
      user.credits--;
    }
    updateCreditsUI();

    const resultArea = document.getElementById('resultArea');
    if (resultArea) {
      resultArea.style.display = 'block';
      resultArea.scrollIntoView({ behavior: 'smooth' });
    }
  } catch (err) {
    alert(`Errore durante la simulazione: ${err.message}`);
  } finally {
    generateBtn.innerText = prevBtnText || 'Genera Simulazione Visual INFIX®';
    generateBtn.disabled = false;
  }
});

checkUserAccess();
