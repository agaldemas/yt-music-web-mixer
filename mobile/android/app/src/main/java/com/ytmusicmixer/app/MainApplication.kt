package com.ytmusicmixer.app

import android.app.Application
import com.facebook.react.PackageList
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost

class MainApplication : Application(), ReactApplication {

  override val reactHost: ReactHost by lazy {
    getDefaultReactHost(
      context = applicationContext,
      packageList =
        PackageList(this).packages.apply {
          // Native bridges for background playback and SAF folder selection.
          add(PlaybackPackage())
        },
      // The JS bundle is always embedded (see `debuggableVariants = []` in app/build.gradle):
      // this app never runs against Metro, so never ask for a dev server.
      useDevSupport = false,
    )
  }

  override fun onCreate() {
    super.onCreate()
    loadReactNative(this)
  }
}
