package id.khenambay.app

import android.content.Context
import android.content.Intent
import android.net.ConnectivityManager
import android.net.NetworkCapabilities
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognitionListener
import android.speech.RecognizerIntent
import android.speech.SpeechRecognizer
import org.json.JSONObject

/**
 * Pengenal suara bawaan HP untuk halaman web (WebView tidak punya webkitSpeechRecognition).
 * Dipakai pendata untuk "ceritakan potensinya" dan untuk bertanya ke Cenra.
 *
 * Mode bercerita (continuous): mesin suara Android berhenti sendiri setiap kali pembicara diam sejenak.
 * Setiap kalimat dibuat sesi baru dengan jeda singkat, karena memanggil startListening lagi pada sesi yang
 * sama sering ditolak HP (ERROR_CLIENT / ERROR_RECOGNIZER_BUSY) sehingga rekaman terputus setelah kalimat pertama.
 */
class NativeSpeech(private val ctx: Context, private val emit: (String) -> Unit) {
    private val main = Handler(Looper.getMainLooper())
    private var sr: SpeechRecognizer? = null
    private var lang = "id-ID"
    private var interim = true
    private var continuous = false
    private var stopping = false
    private var running = false
    private var quietRestarts = 0
    private var errorRestarts = 0
    private var lastLevelAt = 0L

    private val restartTask = Runnable { if (running && !stopping) begin() }
    private val stopTimeout = Runnable { if (running) finish() }

    fun available(): Boolean = SpeechRecognizer.isRecognitionAvailable(ctx)

    fun start(lang: String, interim: Boolean, continuous: Boolean) {
        if (!available()) {
            js("error", err = "service-not-allowed")
            js("end")
            return
        }
        // Sesi lama ditutup diam-diam: bridge.js sudah memindahkan "active" ke sesi baru,
        // jadi sinyal "end" untuk sesi lama akan salah menghentikan sesi baru.
        running = false
        release()
        this.lang = lang
        this.interim = interim
        this.continuous = continuous
        stopping = false
        running = true
        quietRestarts = 0
        errorRestarts = 0
        js("start")
        begin()
    }

    fun stop() {
        if (!running) return
        stopping = true
        main.removeCallbacks(restartTask)
        val r = sr
        if (r == null) {
            // Sedang jeda antar kalimat: tidak ada yang perlu ditunggu.
            finish()
            return
        }
        r.stopListening()
        // Bila mesin suara tidak mengirim hasil lagi, tutup sesi setelah 1,5 detik.
        main.removeCallbacks(stopTimeout)
        main.postDelayed(stopTimeout, 1500)
    }

    fun release() {
        main.removeCallbacks(restartTask)
        main.removeCallbacks(stopTimeout)
        sr?.let {
            try { it.cancel() } catch (e: Exception) {}
            try { it.destroy() } catch (e: Exception) {}
        }
        sr = null
    }

    private fun online(): Boolean {
        val cm = ctx.getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager ?: return true
        val caps = cm.getNetworkCapabilities(cm.activeNetwork) ?: return false
        return caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
    }

    /** Mulai satu sesi dengar dengan pengenal suara yang baru. */
    private fun begin() {
        release()
        val r = try {
            SpeechRecognizer.createSpeechRecognizer(ctx)
        } catch (e: Exception) {
            null
        }
        if (r == null) {
            js("error", err = "service-not-allowed")
            finish()
            return
        }
        r.setRecognitionListener(listener)
        sr = r
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, lang)
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_PREFERENCE, lang)
            putExtra(RecognizerIntent.EXTRA_PARTIAL_RESULTS, interim)
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            putExtra(RecognizerIntent.EXTRA_CALLING_PACKAGE, ctx.packageName)
            // Tanpa sinyal: pakai paket bahasa offline di HP bila sudah terpasang.
            putExtra(RecognizerIntent.EXTRA_PREFER_OFFLINE, !online())
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 2500L)
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS, 2000L)
        }
        try {
            r.startListening(intent)
        } catch (e: Exception) {
            js("error", err = "audio-capture")
            finish()
        }
    }

    private fun restartSoon(delayMs: Long) {
        release()
        main.postDelayed(restartTask, delayMs)
    }

    private fun finish() {
        if (!running) return
        running = false
        release()
        js("end")
    }

    private val listener = object : RecognitionListener {
        override fun onReadyForSpeech(params: Bundle?) { js("ready") }
        override fun onBeginningOfSpeech() {}
        override fun onBufferReceived(buffer: ByteArray?) {}
        override fun onEndOfSpeech() {}
        override fun onEvent(eventType: Int, params: Bundle?) {}

        override fun onRmsChanged(rmsdB: Float) {
            val now = System.currentTimeMillis()
            if (now - lastLevelAt < 90) return
            lastLevelAt = now
            js("level", rmsdB.toString())
        }

        override fun onPartialResults(partialResults: Bundle?) {
            first(partialResults)?.takeIf { it.isNotBlank() }?.let { js("result", it, false) }
        }

        override fun onResults(results: Bundle?) {
            val text = first(results)?.takeIf { it.isNotBlank() }
            if (text != null) {
                js("result", text, true)
                quietRestarts = 0
                errorRestarts = 0
            }
            // Mode bercerita panjang: dengarkan lagi sampai petugas menekan tombol berhenti.
            if (continuous && !stopping && running) restartSoon(250) else finish()
        }

        override fun onError(error: Int) {
            if (!running) return
            if (stopping) {
                finish()
                return
            }
            val quiet = error == SpeechRecognizer.ERROR_NO_MATCH || error == SpeechRecognizer.ERROR_SPEECH_TIMEOUT
            // 5 = ERROR_CLIENT, 8 = ERROR_RECOGNIZER_BUSY, 11 = ERROR_SERVER_DISCONNECTED: biasanya hilang bila sesi dibuat ulang.
            val transient = error == SpeechRecognizer.ERROR_CLIENT || error == SpeechRecognizer.ERROR_RECOGNIZER_BUSY || error == 11
            if (continuous && quiet && quietRestarts < 6) {
                quietRestarts++
                restartSoon(250)
                return
            }
            if (transient && errorRestarts < 3) {
                errorRestarts++
                restartSoon(500)
                return
            }
            val code = when (error) {
                SpeechRecognizer.ERROR_NETWORK, SpeechRecognizer.ERROR_NETWORK_TIMEOUT, SpeechRecognizer.ERROR_SERVER -> "network"
                SpeechRecognizer.ERROR_INSUFFICIENT_PERMISSIONS -> "not-allowed"
                SpeechRecognizer.ERROR_AUDIO -> "audio-capture"
                12, 13 -> "language-not-supported" // ERROR_LANGUAGE_NOT_SUPPORTED, ERROR_LANGUAGE_UNAVAILABLE
                SpeechRecognizer.ERROR_CLIENT, SpeechRecognizer.ERROR_RECOGNIZER_BUSY, 11 -> "busy"
                else -> "no-speech"
            }
            js("error", err = code)
            finish()
        }
    }

    private fun first(b: Bundle?): String? = b?.getStringArrayList(SpeechRecognizer.RESULTS_RECOGNITION)?.firstOrNull()

    private fun js(type: String, text: String = "", isFinal: Boolean = false, err: String = "") {
        emit("window.__khSpeech&&__khSpeech(${JSONObject.quote(type)},${JSONObject.quote(text)},$isFinal,${JSONObject.quote(err)})")
    }
}
