Pod::Spec.new do |s|
  s.name           = 'LocalAI'
  s.version        = '0.1.0'
  s.summary        = 'Persistent AI model library, background downloads, and Vision OCR for Thrivefold iOS'
  s.description    = 'Manages user-selected persistent AI model folders, security-scoped bookmarks, iCloud offline checks, background URLSession downloads, and PDFKit/Vision OCR on iOS.'
  s.license        = 'MIT'
  s.author         = 'Amit Dev Labs'
  s.homepage       = 'https://thrivefold.app'
  s.platforms      = { :ios => '15.1' }
  s.source         = { git: '' }
  s.static_framework = true
  s.dependency 'ExpoModulesCore'
  s.frameworks     = 'UIKit', 'UniformTypeIdentifiers', 'PDFKit', 'Vision', 'NaturalLanguage'
  s.source_files   = '**/*.{h,m,mm,swift}'
end
