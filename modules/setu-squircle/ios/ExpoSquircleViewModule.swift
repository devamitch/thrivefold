import ExpoModulesCore
import UIKit

public class ExpoSquircleViewModule: Module {
  public func definition() -> ModuleDefinition {
    Name("ExpoSquircleView")

    View(ExpoSquircleUIView.self) {
      Prop("squircleBackgroundColor") { (view: ExpoSquircleUIView, color: UIColor?) in
        view.backgroundColor = color ?? .clear
      }
      Prop("squircleBorderColor") { (view: ExpoSquircleUIView, color: UIColor?) in
        view.layer.borderColor = color?.cgColor
      }
      Prop("squircleBorderWidth") { (view: ExpoSquircleUIView, width: CGFloat?) in
        view.layer.borderWidth = width ?? 0
      }
      Prop("squircleRadius") { (view: ExpoSquircleUIView, radius: CGFloat?) in
        view.squircleRadius = radius ?? 0
      }
      Prop("shape") { (view: ExpoSquircleUIView, shape: String?) in
        view.shapeMode = shape ?? "squircle"
      }
      Prop("clipContent") { (view: ExpoSquircleUIView, clip: Bool?) in
        view.clipsToBounds = clip ?? false
      }
    }
  }
}

public class ExpoSquircleUIView: ExpoView {
  var squircleRadius: CGFloat = 0 {
    didSet { updateCorners() }
  }
  var shapeMode: String = "squircle" {
    didSet { updateCorners() }
  }

  public override func layoutSubviews() {
    super.layoutSubviews()
    updateCorners()
  }

  private func updateCorners() {
    layer.cornerCurve = shapeMode == "rounded" ? .circular : .continuous
    switch shapeMode {
    case "circle", "pill":
      layer.cornerRadius = min(bounds.width, bounds.height) / 2.0
    default:
      layer.cornerRadius = squircleRadius
    }
  }
}
