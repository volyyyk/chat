require 'json'

package = JSON.parse(File.read(File.join(__dir__, '..', 'package.json')))

Pod::Spec.new do |s|
  s.name           = 'MedcoreCrypto'
  s.version        = package['version']
  s.summary        = package['description']
  s.description    = package['description']
  s.license        = package['license']
  s.author         = 'MedChat'
  s.homepage       = 'https://example.invalid/medchat'
  s.platforms      = { :ios => '13.0' }
  s.swift_version  = '5.4'
  s.source         = { git: 'https://example.invalid/medchat.git' }
  s.static_framework = true

  s.dependency 'ExpoModulesCore'

  # Сгенерированные файлы UniFFI (medchat_core.swift, medchat_coreFFI.h,
  # medchat_coreFFI.modulemap) и MedchatCore.xcframework кладутся в ios/
  # вручную из артефактов CI (см. README.md), в git их нет.
  s.source_files = '*.{h,m,swift}'
  s.vendored_frameworks = 'MedchatCore.xcframework'

  s.pod_target_xcconfig = {
    'DEFINES_MODULE' => 'YES',
    'SWIFT_COMPILATION_MODE' => 'wholemodule'
  }
end
