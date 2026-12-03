Pod::Spec.new do |s|
  s.name           = 'AlarmScheduler'
  s.version        = '0.1.0'
  s.summary        = 'Native alarm scheduler for Thrivefold'
  s.description    = 'Schedules recurring mindfulness and routine alarms via UNUserNotificationCenter'
  s.license        = 'MIT'
  s.author         = 'Amit Dev Labs'
  s.homepage       = 'https://thrivefold.app'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.source_files   = '**/*.{h,m,mm,swift}'
end
