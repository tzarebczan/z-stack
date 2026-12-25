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
    sourceSets { getByName("main").jniLibs.directories.add("jniLibs") }
    // `node scripts/build-aleo-native.mjs test-page` writes it.
    sourceSets { getByName("androidTest").assets.directories.add("../test-page") }
}

dependencies {
    api("androidx.webkit:webkit:1.14.0")
    testImplementation("junit:junit:4.13.2")
    testImplementation("org.json:json:20180813")
    androidTestImplementation("androidx.test:runner:1.7.0")
    androidTestImplementation("androidx.test.ext:junit:1.3.0")
}
