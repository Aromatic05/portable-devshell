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

val androidAbis = mapOf(
    "arm64" to "arm64-v8a",
    "x64" to "x86_64",
)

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
    }

    flavorDimensions += "abi"
    productFlavors {
        androidAbis.forEach { (arch, abi) ->
            create(arch) {
                dimension = "abi"
                ndk { abiFilters += abi }
                buildConfigField("String", "APK_ARCH", "\"$arch\"")
            }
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

        val debugKeystorePath = System.getenv("ANDROID_DEBUG_KEYSTORE_PATH")
            ?: (project.findProperty("androidDebugKeystorePath") as String?)
        val debugStorePassword = System.getenv("ANDROID_DEBUG_KEYSTORE_PASSWORD")
            ?: (project.findProperty("androidDebugKeystorePassword") as String?)
        val debugKeyAlias = System.getenv("ANDROID_DEBUG_KEY_ALIAS")
            ?: (project.findProperty("androidDebugKeyAlias") as String?)
        val debugKeyPassword = System.getenv("ANDROID_DEBUG_KEY_PASSWORD")
            ?: (project.findProperty("androidDebugKeyPassword") as String?)
        if (!debugKeystorePath.isNullOrBlank()) {
            val debugKsFile = file(debugKeystorePath)
            if (!debugKsFile.isFile) {
                throw GradleException("ANDROID_DEBUG_KEYSTORE_PATH does not point to an existing file: $debugKeystorePath")
            }
            if (debugStorePassword.isNullOrBlank() || debugKeyAlias.isNullOrBlank() || debugKeyPassword.isNullOrBlank()) {
                throw GradleException(
                    "Debug keystore is configured, but ANDROID_DEBUG_KEYSTORE_PASSWORD, ANDROID_DEBUG_KEY_ALIAS, or ANDROID_DEBUG_KEY_PASSWORD is missing.",
                )
            }
            getByName("debug") {
                storeFile = debugKsFile
                storePassword = debugStorePassword
                keyAlias = debugKeyAlias
                keyPassword = debugKeyPassword
            }
        }
    }

    buildTypes {
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            signingConfig = signingConfigs.findByName("release")
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
        debug {
            applicationIdSuffix = ".debug"
            isDebuggable = true
            signingConfig = signingConfigs.getByName("debug")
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
        dex { useLegacyPackaging = true }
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

val releaseSigningTasks = Regex("(assemble|bundle|package)(Arm64|X64)?Release")
tasks.matching { it.name.matches(releaseSigningTasks) }.configureEach {
    doFirst {
        if (android.signingConfigs.findByName("release") == null) {
            throw GradleException(
                "Release signing configuration is required for ${name}. " +
                    "Provide ANDROID_KEYSTORE_PATH, ANDROID_KEYSTORE_PASSWORD, ANDROID_KEY_ALIAS, and ANDROID_KEY_PASSWORD.",
            )
        }
    }
}

val nativeAssetsDir = providers.gradleProperty("nativeAssetsDir").orNull?.let { file(it) }
androidAbis.forEach { (arch, abi) ->
    val cpu = if (arch == "arm64") "aarch64" else "x86_64"
    val androidTarget = "$cpu-linux-android"
    val linuxTarget = "$cpu-unknown-linux-musl"
    val natives = listOf(
        Triple(androidTarget, "devshell-android-container", "libdevshell_container.so"),
        Triple(linuxTarget, "devshell-worker", "libdevshell_worker_linux.so"),
        Triple(androidTarget, "devshell-worker", "libdevshell_worker_android.so"),
        Triple(androidTarget, "devshell-proot", "libproot.so"),
    ).associate { (target, binary, library) ->
        val asset = if (binary == "devshell-worker") {
            val os = if (target == linuxTarget) "linux" else "android"
            "$binary-$os-$arch"
        } else {
            "$binary-$arch"
        }
        val input = nativeAssetsDir?.resolve(asset)
            ?: repoRoot.file("target/$target/release/$binary").asFile
        library to input
    }
    val output = layout.buildDirectory.dir("generated/devshellJniLibs/$arch")
    val flavorName = arch.replaceFirstChar { it.uppercaseChar() }
    val stage = tasks.register("sync${flavorName}NativeBinaries") {
        inputs.files(natives.values)
        outputs.dir(output)
        doLast {
            val missing = natives.filterValues { !it.isFile || it.length() == 0L }
            check(missing.isEmpty()) {
                "Missing required native binaries for $abi:\n" +
                    missing.entries.joinToString("\n") { " - ${it.key} (expected ${it.value})" }
            }
            val abiDir = output.get().dir(abi).asFile
            abiDir.mkdirs()
            natives.forEach { (library, input) -> input.copyTo(abiDir.resolve(library), overwrite = true) }
        }
    }
    android.sourceSets[arch].jniLibs.srcDir(output)
    tasks.matching { it.name.startsWith("merge$flavorName") && it.name.endsWith("JniLibFolders") }
        .configureEach { dependsOn(stage) }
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
