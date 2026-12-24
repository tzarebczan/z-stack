plugins {
    id("com.android.library")
}

android {
    namespace = "org.zstack.aleo"
    compileSdk = 36
    defaultConfig {
        minSdk = 28
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
        consumerProguardFiles("consumer-rules.pro")
    }
    // `node scripts/build-aleo-native.mjs android` writes them.
    sourceSets["main"].jniLibs.directories.add("jniLibs")
    // A transfer to prove.
    sourceSets["androidTest"].assets.directories.add("../../../crates/aleo-prover/tests/fixtures")
}

dependencies {
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
    androidTestImplementation("androidx.webkit:webkit:1.14.0")
}
