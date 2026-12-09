plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("org.jetbrains.kotlin.plugin.compose")
    id("org.jetbrains.kotlin.plugin.serialization")
}

val repoRoot = rootProject.layout.projectDirectory.dir("..")
val packageJsonVersion: String = run {
    val pkgFile = repoRoot.file("package.json").asFile
    if (pkgFile.isFile) {
        Regex(""""version"\s*:\s*"([^"]+)"""")
            .find(pkgFile.readText())
            ?.groupValues
            ?.getOrNull(1)
            ?: "1.3.0"
    } else {
        "1.3.0"
    }
}
val computedVersionCode: Int = run {
    val parts = packageJsonVersion.substringBefore('-').split('.').mapNotNull { it.toIntOrNull() }
    val major = parts.getOrElse(0) { 1 }
    val minor = parts.getOrElse(1) { 0 }
    val patch = parts.getOrElse(2) { 0 }
    (major * 10000 + minor * 100 + patch).coerceAtLeast(1)
}

android {
    namespace = "com.portabledevshell.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.portabledevshell.android"
        minSdk = 28
        // Target API 28 (same as Termux) so rootless PRoot can execve Arch Linux ELF
        // binaries unpacked under app data without hitting Android 10+ W^X SELinux denials.
        targetSdk = 28
        versionCode = computedVersionCode
        versionName = packageJsonVersion

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        ndk {
            abiFilters += listOf("arm64-v8a", "x86_64")
        }
    }

    signingConfigs {
        val keystorePath = System.getenv("ANDROID_KEYSTORE_PATH")
            ?: (project.findProperty("androidKeystorePath") as String?)
        val releaseStorePassword = System.getenv("ANDROID_KEYSTORE_PASSWORD")
            ?: (project.findProperty("androidKeystorePassword") as String?)
        val releaseKeyAlias = System.getenv("ANDROID_KEY_ALIAS")
            ?: (project.findProperty("androidKeyAlias") as String?)
        val releaseKeyPassword = System.getenv("ANDROID_KEY_PASSWORD")
            ?: (project.findProperty("androidKeyPassword") as String?)
        if (!keystorePath.isNullOrBlank()) {
            val ksFile = file(keystorePath)
            if (!ksFile.isFile) {
                throw GradleException("ANDROID_KEYSTORE_PATH does not point to an existing file: $keystorePath")
            }
            if (releaseStorePassword.isNullOrBlank() || releaseKeyAlias.isNullOrBlank() || releaseKeyPassword.isNullOrBlank()) {
                throw GradleException(
                    "Release keystore is configured, but ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, or ANDROID_KEY_PASSWORD is missing.",
                )
            }
            create("release") {
                storeFile = ksFile
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            signingConfig = signingConfigs.findByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
        debug {
            isDebuggable = true
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures {
        compose = true
        buildConfig = true
    }

    lint {
        // Intentional targetSdk = 28 for sideloaded rootless PRoot Arch Linux support.
        disable += "ExpiredTargetSdkVersion"
    }

    packaging {
        jniLibs {
            // Required so libdevshell_container.so, libproot.so & libdevshell_worker*.so are extracted
            // to nativeLibraryDir with executable permissions on Android 10+.
            useLegacyPackaging = true
        }
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }
}

val generatedJniDir = layout.buildDirectory.dir("generated/devshellJniLibs")
android.sourceSets["main"].jniLibs.srcDir(generatedJniDir)

tasks.matching {
    it.name == "assembleRelease" || it.name == "bundleRelease" || it.name == "packageRelease"
}.configureEach {
    doFirst {
        if (android.signingConfigs.findByName("release") == null) {
            throw GradleException(
                "Release signing configuration is required for ${name}. " +
                    "Provide ANDROID_KEYSTORE_PATH, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, and ANDROID_KEY_PASSWORD.",
            )
        }
    }
}

val requireNativeBinaries =
    (project.findProperty("requireNativeBinaries") as String?)?.equals("true", ignoreCase = true) == true
val nativeAssetsDirProp = project.findProperty("nativeAssetsDir") as String?

val syncNativeBinaries = tasks.register("syncNativeBinaries") {
    doLast {
        val assetDir = nativeAssetsDirProp?.takeIf { it.isNotBlank() }?.let { File(it) }
        fun resolveBinary(cargoRelPath: String, assetFileName: String): File {
            val fromAsset = assetDir?.let { File(it, assetFileName) }
            if (fromAsset != null && fromAsset.isFile) return fromAsset
            return repoRoot.file(cargoRelPath).asFile
        }
        val copies = listOf(
            Triple(
                resolveBinary(
                    "target/aarch64-linux-android/release/devshell-android-container",
                    "devshell-android-container-arm64",
                ),
                "arm64-v8a",
                "libdevshell_container.so",
            ),
            Triple(
                resolveBinary(
                    "target/x86_64-linux-android/release/devshell-android-container",
                    "devshell-android-container-x64",
                ),
                "x86_64",
                "libdevshell_container.so",
            ),
            Triple(
                resolveBinary(
                    "target/aarch64-unknown-linux-musl/release/devshell-worker",
                    "devshell-worker-linux-arm64",
                ),
                "arm64-v8a",
                "libdevshell_worker_linux.so",
            ),
            Triple(
                resolveBinary(
                    "target/x86_64-unknown-linux-musl/release/devshell-worker",
                    "devshell-worker-linux-x64",
                ),
                "x86_64",
                "libdevshell_worker_linux.so",
            ),
            Triple(
                resolveBinary(
                    "target/aarch64-linux-android/release/devshell-worker",
                    "devshell-worker-android-arm64",
                ),
                "arm64-v8a",
                "libdevshell_worker_android.so",
            ),
            Triple(
                resolveBinary(
                    "target/x86_64-linux-android/release/devshell-worker",
                    "devshell-worker-android-x64",
                ),
                "x86_64",
                "libdevshell_worker_android.so",
            ),
            Triple(
                resolveBinary(
                    "target/aarch64-linux-android/release/devshell-proot",
                    "devshell-proot-arm64",
                ),
                "arm64-v8a",
                "libproot.so",
            ),
            Triple(
                resolveBinary(
                    "target/x86_64-linux-android/release/devshell-proot",
                    "devshell-proot-x64",
                ),
                "x86_64",
                "libproot.so",
            ),
        )
        val outBase = generatedJniDir.get().asFile
        val missing = mutableListOf<String>()
        for ((src, abi, dstName) in copies) {
            if (src.isFile) {
                val abiDir = File(outBase, abi)
                abiDir.mkdirs()
                src.copyTo(File(abiDir, dstName), overwrite = true)
            } else {
                missing += "$abi/$dstName (expected ${src.absolutePath})"
            }
        }
        if (requireNativeBinaries && missing.isNotEmpty()) {
            throw GradleException(
                "Missing required native binaries for Android APK:\n - ${missing.joinToString("\n - ")}",
            )
        }
    }
}

tasks.configureEach {
    if (name.startsWith("merge") && name.endsWith("JniLibFolders")) {
        dependsOn(syncNativeBinaries)
    }
}

dependencies {
    implementation(platform("androidx.compose:compose-bom:2025.05.00"))
    implementation("androidx.compose.ui:ui")
    implementation("androidx.compose.ui:ui-graphics")
    implementation("androidx.compose.ui:ui-tooling-preview")
    implementation("androidx.compose.material3:material3")
    implementation("androidx.compose.material:material-icons-extended")

    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.lifecycle:lifecycle-runtime-ktx:2.8.7")
    implementation("androidx.lifecycle:lifecycle-runtime-compose:2.8.7")
    implementation("androidx.lifecycle:lifecycle-viewmodel-compose:2.8.7")
    implementation("androidx.activity:activity-compose:1.10.0")

    implementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.9.0")
    implementation("org.jetbrains.kotlinx:kotlinx-serialization-json:1.7.3")

    // Native terminal emulator & view (Apache-2.0, zero WebView).
    implementation("com.github.termux.termux-app:terminal-view:0.118.3")
    implementation("com.github.termux.termux-app:terminal-emulator:0.118.3")

    // Root shell integration (KernelSU / Magisk / APatch / su).
    implementation("com.github.topjohnwu.libsu:core:5.2.1")

    // HTTP client for pairing redeem, session sync, and rootfs downloads.
    implementation("com.squareup.okhttp3:okhttp:4.12.0")

    // CameraX + ZXing Core for Play-Services-free QR pairing scanner.
    implementation("androidx.camera:camera-core:1.4.2")
    implementation("androidx.camera:camera-camera2:1.4.2")
    implementation("androidx.camera:camera-lifecycle:1.4.2")
    implementation("androidx.camera:camera-view:1.4.2")
    implementation("com.google.zxing:core:3.5.3")

    testImplementation("junit:junit:4.13.2")
    testImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-test:1.9.0")
    debugImplementation("androidx.compose.ui:ui-tooling")
}
