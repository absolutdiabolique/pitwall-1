plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

fun prop(name: String, fallback: String = "") = (findProperty(name) as String?)?.trim() ?: fallback
val gitCount = runCatching {
    providers.exec { commandLine("git", "rev-list", "--count", "HEAD") }.standardOutput.asText.get().trim().toInt()
}.getOrDefault(1)

android {
    namespace = "app.pitwall.android"
    compileSdk = 35

    defaultConfig {
        applicationId = "app.pitwall.android"
        minSdk = 26
        targetSdk = 35
        versionCode = gitCount
        versionName = "0.1.$gitCount"
        buildConfigField("String", "DEFAULT_SITE", "\"${prop("pitwall.site", "https://pitwalls.vercel.app")}\"")
        buildConfigField("String", "DEFAULT_API", "\"${prop("pitwall.api")}\"")
    }

    buildTypes {
        debug {
            applicationIdSuffix = ".debug"
            versionNameSuffix = "-debug"
        }
        release {
            isMinifyEnabled = true
            isShrinkResources = true
            proguardFiles(getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro")
            // No signing config on purpose: release signing keys never live in this repo.
        }
    }
    buildFeatures { buildConfig = true }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/site"))
    // .glb models and fonts are already compressed; storing them keeps the asset loader fast
    androidResources { noCompress += listOf("glb", "png", "jpg", "webp") }
}

// The web viewer (../static) ships inside the APK as a built-in copy, used offline or when the site is down.
val syncSite by tasks.registering(Sync::class) {
    from(rootProject.file("../static")) {
        exclude("config.js", ".vercel/**", "**/.DS_Store", "vercel.json")
    }
    into(layout.buildDirectory.dir("generated/site/www"))
}
tasks.named("preBuild") { dependsOn(syncSite) }

dependencies {
    implementation("androidx.core:core-ktx:1.15.0")
    implementation("androidx.appcompat:appcompat:1.7.0")
    implementation("androidx.activity:activity-ktx:1.9.3")
    implementation("com.google.android.material:material:1.12.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.work:work-runtime-ktx:2.10.0")
    implementation("androidx.preference:preference-ktx:1.2.1")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20240303")
}
