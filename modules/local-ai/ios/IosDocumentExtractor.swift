import Foundation
import PDFKit
import UIKit
import Vision

enum IosDocumentExtractor {
  static func extractText(uriString: String, mime: String?, script: String?) throws -> [String: Any] {
    guard let url = URL(string: uriString) else {
      throw NSError(domain: "LocalAI", code: 10, userInfo: [NSLocalizedDescriptionKey: "Invalid document URI"])
    }
    let accessed = url.startAccessingSecurityScopedResource()
    defer { if accessed { url.stopAccessingSecurityScopedResource() } }

    let resolvedMime = mime ?? ""
    if resolvedMime.contains("pdf") || url.pathExtension.lowercased() == "pdf" {
      guard let pdf = PDFDocument(url: url) else {
        throw NSError(domain: "LocalAI", code: 11, userInfo: [NSLocalizedDescriptionKey: "Could not open PDF document"])
      }
      var pages: [[String: Any]] = []
      for idx in 0..<pdf.pageCount {
        guard let page = pdf.page(at: idx) else { continue }
        let text = page.string ?? ""
        pages.append(["page": idx + 1, "text": text])
      }
      return [
        "name": url.lastPathComponent,
        "mime": resolvedMime.isEmpty ? "application/pdf" : resolvedMime,
        "method": "pdf-ocr",
        "pages": pages,
      ]
    }

    if let image = UIImage(contentsOfFile: url.path), let cgImage = image.cgImage {
      let text = try recognizeText(cgImage: cgImage)
      return [
        "name": url.lastPathComponent,
        "mime": resolvedMime.isEmpty ? "image/jpeg" : resolvedMime,
        "method": "image-ocr",
        "pages": [["page": 1, "text": text]],
      ]
    }

    let rawText = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
    return [
      "name": url.lastPathComponent,
      "mime": resolvedMime.isEmpty ? "text/plain" : resolvedMime,
      "method": "text",
      "pages": [["page": 1, "text": rawText]],
    ]
  }

  private static func recognizeText(cgImage: CGImage) throws -> String {
    var recognized = ""
    var ocrError: Error?
    let semaphore = DispatchSemaphore(value: 0)
    let request = VNRecognizeTextRequest { req, err in
      if let err = err {
        ocrError = err
      } else if let observations = req.results as? [VNRecognizedTextObservation] {
        recognized = observations.compactMap { $0.topCandidates(1).first?.string }.joined(separator: "\n")
      }
      semaphore.signal()
    }
    request.recognitionLevel = .accurate
    request.usesLanguageCorrection = true
    let handler = VNImageRequestHandler(cgImage: cgImage, options: [:])
    try handler.perform([request])
    semaphore.wait()
    if let err = ocrError { throw err }
    return recognized
  }
}
