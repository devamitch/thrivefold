Pod::Spec.new do |s|
  s.name           = 'ExpoSquircleView'
  s.version        = '0.1.0'
  s.summary        = 'Native continuous-curve squircle view for Thrivefold'
  s.description    = 'Renders Apple continuous corner curve squircle views on iOS'
  s.license        = 'MIT'
  s.author         = 'Amit Dev Labs'
  s.homepage       = 'https://thrivefold.app'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = '**/*.{h,m,mm,swift}'
end
