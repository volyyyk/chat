require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'MedcoreCrypto'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = package['license']
  s.author         = 'MedChat'
  s.homepage       = 'https://github.com/volyyyk/chat'
  s.platforms      = { :ios => '16.4' }
  s.swift_version  = '5.9'
  s.source         = { git: 'https://github.com/volyyyk/chat.git', branch: 'main' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # Сгенерированные файлы UniFFI (medchat_core.swift, medchat_coreFFI.h,
  # medchat_coreFFI.modulemap) и MedchatCore.xcframework кладутся в ios/
  # вручную из артефактов CI (см. README.md), в git их нет.
  s.source_files = '*.{h,m,swift}'
  # This XCFramework contains static libmedchat_core.a slices, not .framework bundles.
  s.vendored_frameworks = 'MedchatCore.xcframework'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule',
    # CocoaPods currently emits -lmedchat_core but does not add the static
    # library slice directory to LIBRARY_SEARCH_PATHS for this custom XCFramework.
    'LIBRARY_SEARCH_PATHS[sdk=iphoneos*]' => '"$(PODS_ROOT)/../../modules/medcore-crypto/ios/MedchatCore.xcframework/ios-arm64" $(inherited)',
    'LIBRARY_SEARCH_PATHS[sdk=iphonesimulator*]' => '"$(PODS_ROOT)/../../modules/medcore-crypto/ios/MedchatCore.xcframework/ios-arm64-simulator" $(inherited)'
  }
end
