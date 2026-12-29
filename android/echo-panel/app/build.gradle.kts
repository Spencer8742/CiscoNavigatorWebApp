plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.spencer.echopanel"
    compileSdk = 35

    defaultConfig {
        applicationId = "com.spencer.echopanel"
        minSdk = 23
        targetSdk = 35
        versionCode = 15
        versionName = "3.0"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"),
                "proguard-rules.pro",
            )
        }
    }

    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }

    kotlinOptions {
        jvmTarget = "17"
    }

    buildFeatures { buildConfig = true }
    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/panelAssets"))
}

val bundlePanel by tasks.registering(Sync::class) {
    from("../../../panel/dist") { exclude("**/*.map") }
    into(layout.buildDirectory.dir("generated/panelAssets/panel"))
    doFirst { check(file("../../../panel/dist/index.html").exists()) { "Run npm run build --workspace panel first" } }
}
tasks.named("preBuild") { dependsOn(bundlePanel) }
