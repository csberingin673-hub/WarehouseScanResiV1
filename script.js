const APPS_SCRIPT_URL = "https://script.google.com/macros/s/AKfycbxl27l6Y1eegB6loAU4lB-2-YFfbLdJi2qyUeLi8J7xMf1MpGBLqj_Vj8Kv-tbFDpdm/exec";
const SCAN_COOLDOWN_MS = 3000;

let html5QrCode     = null;
let lastScannedCode = null;
let lastScannedTime = 0;

// Cache lokal: semua resi yang sudah pernah discan (dari server + sesi ini)
const knownResi    = new Set();
// Antrian kirim ulang kalau koneksi putus
const pendingQueue = [];

const btnStart    = document.getElementById("btnStart");
const btnStop     = document.getElementById("btnStop");
const statusBox   = document.getElementById("statusBox");
const statusResi  = document.getElementById("statusResi");
const resiText    = document.getElementById("resiText");
const scanTime    = document.getElementById("scanTime");
const historyList = document.getElementById("historyList");

// ---------------------------------------------------------------
// Audio (AudioContext dibuat sekali & dipakai ulang, lebih ringan)
// ---------------------------------------------------------------
let audioCtx = null;

function getAudioCtx() {
  if (!audioCtx) {
    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  }
  if (audioCtx.state === "suspended") audioCtx.resume();
  return audioCtx;
}

function playBeep(frequency, duration, times, gap) {
  times = times || 1;
  gap   = gap   || 0.22;
  try {
    var ctx = getAudioCtx();
    for (var i = 0; i < times; i++) {
      var osc  = ctx.createOscillator();
      var gain = ctx.createGain();
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.type = "square";
      osc.frequency.value = frequency;
      var start = ctx.currentTime + i * (duration + gap);
      gain.gain.setValueAtTime(0.4, start);
      gain.gain.exponentialRampToValueAtTime(0.001, start + duration);
      osc.start(start);
      osc.stop(start + duration);
    }
  } catch (e) {}
}

function bipValid()     { playBeep(1000, 0.15, 1); }
function bipDuplicate() { playBeep(400,  0.18, 2); }

// ---------------------------------------------------------------
// Preload data resi yang sudah ada di server
// ---------------------------------------------------------------
async function loadKnownResi() {
  try {
    var r = await fetch(APPS_SCRIPT_URL + "?action=getData");
    var j = await r.json();
    (j.data || []).forEach(function(d) {
      knownResi.add(String(d.noResi).trim());
    });
  } catch (e) {}
}

// ---------------------------------------------------------------
// Deteksi limitasi iOS: PWA mode "standalone" di iOS < 16.4 memblokir getUserMedia total
// ---------------------------------------------------------------
function isIOSStandaloneBlocked() {
  const isStandalone = window.navigator.standalone === true;
  const match = navigator.userAgent.match(/OS (\d+)_(\d+)/);
  if (isStandalone && match) {
    const major = parseInt(match[1], 10);
    const minor = parseInt(match[2], 10);
    if (major < 16 || (major === 16 && minor < 4)) return true;
  }
  return false;
}

function browserSupportsCamera() {
  return !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia);
}

// ---------------------------------------------------------------
// Scanner
// ---------------------------------------------------------------
function startScanner() {
  if (isIOSStandaloneBlocked()) {
    setStatus("error", "⚠️", "Buka lewat Safari dulu", "Mode app di iOS-mu (di bawah 16.4) tidak izinkan akses kamera. Update iOS atau buka via Safari langsung.");
    return;
  }

  if (!browserSupportsCamera()) {
    setStatus("error", "❌", "Kamera tidak didukung", "Browser ini tidak mendukung akses kamera");
    return;
  }

  // Aktifkan audio saat user tap (syarat browser mobile) + refresh data
  getAudioCtx();
  loadKnownResi();

  html5QrCode = new Html5Qrcode("reader", {
    formatsToSupport: [
      Html5QrcodeSupportedFormats.CODE_128,
      Html5QrcodeSupportedFormats.CODE_39,
      Html5QrcodeSupportedFormats.EAN_13,
      Html5QrcodeSupportedFormats.QR_CODE
    ],
    experimentalFeatures: {
      useBarCodeDetectorIfSupported: true
    },
    verbose: false
  });

  html5QrCode
    .start(
      { facingMode: "environment" },
      {
        fps: 15,
        qrbox: function(w, h) {
          return { width: Math.floor(w * 0.9), height: Math.floor(h * 0.4) };
        },
        videoConstraints: {
          facingMode: { ideal: "environment" },
          width:  { ideal: 1280 },
          height: { ideal: 720 },
          advanced: [{ focusMode: "continuous" }]
        }
      },
      onScanSuccess,
      function() {}
    )
    .then(function() {
      btnStart.disabled = true;
      btnStop.disabled  = false;
      setStatus("idle", "📷", "Arahkan ke Barcode", "");
    })
    .catch(function() {
      setStatus("error", "❌", "Gagal akses kamera", "Pastikan izin kamera aktif");
    });
}

function stopScanner() {
  if (html5QrCode) {
    html5QrCode.stop().then(function() {
      html5QrCode.clear();
      html5QrCode       = null;
      btnStart.disabled = false;
      btnStop.disabled  = true;
      setStatus("idle", "📷", "Siap Scan", "");
    }).catch(function() {});
  }
}

// ---------------------------------------------------------------
// Proses hasil scan (optimistic: cek lokal dulu, server di background)
// ---------------------------------------------------------------
function onScanSuccess(decodedText) {
  var code = decodedText.trim();
  var now  = Date.now();
  if (code === lastScannedCode && now - lastScannedTime < SCAN_COOLDOWN_MS) return;
  lastScannedCode = code;
  lastScannedTime = now;

  var waktu = formatWaktu(new Date());
  resiText.textContent = code;
  scanTime.textContent = waktu;

  if (knownResi.has(code)) {
    setStatus("duplicate", "⚠️", "Sudah Pernah Discan", code);
    addHistory(code, waktu, "duplicate");
    bipDuplicate();
    return;
  }

  // Langsung tampil valid, simpan ke server di background
  knownResi.add(code);
  setStatus("valid", "✅", "Resi Valid", code);
  addHistory(code, waktu, "valid");
  bipValid();
  syncToServer(code, waktu, false);
}

async function syncToServer(noResi, waktu, isRetry) {
  try {
    var response = await fetch(APPS_SCRIPT_URL, {
      method: "POST",
      headers: { "Content-Type": "text/plain;charset=utf-8" },
      body: JSON.stringify({
        action: "checkAndSave",
        noResi: noResi,
        waktu:  waktu
      })
    });
    var result = await response.json();

    // Duplicate dari server = ternyata sudah discan di HP lain.
    // Kalau ini retry, abaikan (bisa jadi request pertama sebenarnya sudah masuk).
    if (result.status === "duplicate" && !isRetry) {
      setStatus("duplicate", "⚠️", "Ternyata sudah discan (HP lain)", noResi);
      addHistory(noResi, waktu, "duplicate");
      bipDuplicate();
    }
  } catch (err) {
    pendingQueue.push({ noResi: noResi, waktu: waktu });
    setStatus("error", "📡", "Offline, akan dikirim ulang", noResi);
  }
}

// Retry otomatis tiap 5 detik
setInterval(function() {
  var item = pendingQueue.shift();
  if (item) syncToServer(item.noResi, item.waktu, true);
}, 5000);

// ---------------------------------------------------------------
// UI helpers
// ---------------------------------------------------------------
function setStatus(type, icon, text, resiInfo) {
  statusBox.className = "status-box status-" + type;
  statusBox.querySelector(".status-icon").textContent = icon;
  statusBox.querySelector(".status-text").textContent = text;
  statusResi.textContent = resiInfo || "";
}

function addHistory(noResi, waktu, type) {
  var li = document.createElement("li");
  li.className = type === "valid" ? "h-valid" : "h-duplicate";
  var icon = type === "valid" ? "✅" : "⚠️";
  li.innerHTML = '<span class="h-resi">' + icon + ' ' + escapeHtml(noResi) + '</span><span class="h-time">' + waktu + '</span>';
  historyList.prepend(li);
}

function formatWaktu(d) {
  var p = function(n) { return String(n).padStart(2, "0"); };
  return p(d.getDate()) + "/" + p(d.getMonth() + 1) + "/" + d.getFullYear() + " " + p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}

function escapeHtml(text) {
  var div = document.createElement("div");
  div.textContent = text;
  return div.innerHTML;
}

// ---------------------------------------------------------------
// Init
// ---------------------------------------------------------------
btnStart.addEventListener("click", startScanner);
btnStop.addEventListener("click", stopScanner);

loadKnownResi(); // preload begitu halaman dibuka
