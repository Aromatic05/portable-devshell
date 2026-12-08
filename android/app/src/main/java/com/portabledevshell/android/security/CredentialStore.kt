package com.portabledevshell.android.security

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * Stores sensitive Control credentials encrypted with an Android Keystore AES-256-GCM key,
 * migrating seamlessly from any legacy plaintext preference values.
 */
class CredentialStore(context: Context) {
    private val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)

    fun readControlUrl(): String = prefs.getString(KEY_CONTROL_URL, "")?.trim().orEmpty()

    fun saveControlUrl(url: String) {
        val trimmed = url.trim()
        prefs.edit().apply {
            if (trimmed.isEmpty()) remove(KEY_CONTROL_URL) else putString(KEY_CONTROL_URL, trimmed)
        }.apply()
    }

    fun readControlToken(): String {
        val encrypted = prefs.getString(KEY_CONTROL_TOKEN_ENC, null)
        if (!encrypted.isNullOrEmpty()) {
            val decrypted = runCatching { decrypt(encrypted) }.getOrNull()
            if (decrypted != null) return decrypted
        }
        // Migrate legacy plaintext token if present
        val legacy = prefs.getString(KEY_LEGACY_TOKEN, null)
        if (!legacy.isNullOrEmpty()) {
            saveControlToken(legacy)
            prefs.edit().remove(KEY_LEGACY_TOKEN).apply()
            return legacy
        }
        return ""
    }

    fun saveControlToken(token: String) {
        val trimmed = token.trim()
        val editor = prefs.edit().remove(KEY_LEGACY_TOKEN)
        if (trimmed.isEmpty()) {
            editor.remove(KEY_CONTROL_TOKEN_ENC)
        } else {
            val encoded = runCatching { encrypt(trimmed) }.getOrNull()
            if (encoded != null) {
                editor.putString(KEY_CONTROL_TOKEN_ENC, encoded)
            } else {
                // Fallback only on broken keystore emulators so pairing still functions
                editor.putString(KEY_LEGACY_TOKEN, trimmed)
            }
        }
        editor.apply()
    }

    fun clearBinding() {
        prefs.edit()
            .remove(KEY_CONTROL_URL)
            .remove(KEY_CONTROL_TOKEN_ENC)
            .remove(KEY_LEGACY_TOKEN)
            .apply()
    }

    private fun getOrCreateKey(): SecretKey {
        val ks = KeyStore.getInstance(ANDROID_KEYSTORE).apply { load(null) }
        (ks.getKey(KEY_ALIAS, null) as? SecretKey)?.let { return it }
        val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, ANDROID_KEYSTORE)
        val spec = KeyGenParameterSpec.Builder(
            KEY_ALIAS,
            KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT,
        )
            .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
            .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
            .setKeySize(256)
            .build()
        gen.init(spec)
        return gen.generateKey()
    }

    private fun encrypt(plaintext: String): String {
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.ENCRYPT_MODE, getOrCreateKey())
        val iv = cipher.iv
        val ciphertext = cipher.doFinal(plaintext.toByteArray(Charsets.UTF_8))
        val combined = ByteArray(1 + iv.size + ciphertext.size)
        combined[0] = iv.size.toByte()
        System.arraycopy(iv, 0, combined, 1, iv.size)
        System.arraycopy(ciphertext, 0, combined, 1 + iv.size, ciphertext.size)
        return Base64.encodeToString(combined, Base64.NO_WRAP)
    }

    private fun decrypt(encoded: String): String {
        val combined = Base64.decode(encoded, Base64.NO_WRAP)
        require(combined.size > 2)
        val ivLen = combined[0].toInt() and 0xFF
        require(combined.size > 1 + ivLen)
        val iv = combined.copyOfRange(1, 1 + ivLen)
        val ciphertext = combined.copyOfRange(1 + ivLen, combined.size)
        val cipher = Cipher.getInstance(TRANSFORMATION)
        cipher.init(Cipher.DECRYPT_MODE, getOrCreateKey(), GCMParameterSpec(128, iv))
        return String(cipher.doFinal(ciphertext), Charsets.UTF_8)
    }

    companion object {
        private const val PREFS_NAME = "devshell_android_prefs"
        private const val KEY_CONTROL_URL = "control_url"
        private const val KEY_CONTROL_TOKEN_ENC = "control_token_enc"
        private const val KEY_LEGACY_TOKEN = "control_token"
        private const val ANDROID_KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "devshell_control_prefs_key_v1"
        private const val TRANSFORMATION = "AES/GCM/NoPadding"
    }
}
