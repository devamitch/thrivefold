Pod::Spec.new do |s|
  s.name           = 'StepCounter'
  s.version        = '0.1.0'
  s.summary        = 'Native CoreMotion step counter for Thrivefold'
  s.description    = 'Reads hardware pedometer step counts via CMPedometer on iOS'
  s.license        = 'MIT'
  s.author         = 'Amit Dev Labs'
  s.homepage       = 'https://thrivefold.app'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = '**/*.{h,m,mm,swift}'
end
