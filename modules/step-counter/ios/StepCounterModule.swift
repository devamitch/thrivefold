import CoreMotion
import ExpoModulesCore

private let stepDaysStorageKey = "thrivefold.stepcounter.days.v1"
private let lastSampleKey = "thrivefold.stepcounter.lastSampleAt.v1"

public class StepCounterModule: Module {
  private let pedometer = CMPedometer()
  private var liveActive = false

  private lazy var dayFormatter: DateFormatter = {
    let f = DateFormatter()
    f.calendar = Calendar(identifier: .gregorian)
    f.locale = Locale(identifier: "en_US_POSIX")
    f.timeZone = .current
    f.dateFormat = "yyyy-MM-dd"
    return f
  }()

  public func definition() -> ModuleDefinition {
    Name("StepCounter")

    Events("onSteps")

    Function("isAvailable") { () -> Bool in
      return CMPedometer.isStepCountingAvailable()
    }

    Function("hasPermission") { () -> Bool in
      if #available(iOS 11.0, *) {
        let status = CMPedometer.authorizationStatus()
        return status == .authorized
      }
      return CMPedometer.isStepCountingAvailable()
    }

    Function("getDays") { () -> [[String: Any]] in
      return self.loadStoredDays()
    }

    Function("lastSampleAt") { () -> Double? in
      let val = UserDefaults.standard.double(forKey: lastSampleKey)
      return val > 0 ? val : nil
    }

    AsyncFunction("sampleNow") { (promise: Promise) in
      guard CMPedometer.isStepCountingAvailable() else {
        promise.resolve(nil)
        return
      }
      let now = Date()
      let cal = Calendar.current
      let startOfDay = cal.startOfDay(for: now)
      self.pedometer.queryPedometerData(from: startOfDay, to: now) { data, error in
        if error != nil || data == nil {
          promise.resolve(nil)
          return
        }
        let steps = data?.numberOfSteps.intValue ?? 0
        let dateStr = self.dayFormatter.string(from: now)
        let entry: [String: Any] = [
          "date": dateStr,
          "steps": steps,
          "estimated": 0,
          "since": startOfDay.timeIntervalSince1970 * 1000.0,
        ]
        self.upsertDay(entry)
        UserDefaults.standard.set(now.timeIntervalSince1970 * 1000.0, forKey: lastSampleKey)
        promise.resolve(entry)
      }
    }

    Function("startLive") { () -> Bool in
      guard CMPedometer.isStepCountingAvailable() else { return false }
      if self.liveActive { return true }
      self.liveActive = true
      let startOfDay = Calendar.current.startOfDay(for: Date())
      self.pedometer.startUpdates(from: startOfDay) { [weak self] data, error in
        guard let self = self, error == nil, let data = data else { return }
        let now = Date()
        let entry: [String: Any] = [
          "date": self.dayFormatter.string(from: now),
          "steps": data.numberOfSteps.intValue,
          "estimated": 0,
          "since": startOfDay.timeIntervalSince1970 * 1000.0,
        ]
        self.upsertDay(entry)
        UserDefaults.standard.set(now.timeIntervalSince1970 * 1000.0, forKey: lastSampleKey)
        self.sendEvent("onSteps", entry)
      }
      return true
    }

    Function("stopLive") { () in
      if self.liveActive {
        self.pedometer.stopUpdates()
        self.liveActive = false
      }
    }

    Function("scheduleBackground") { () -> Bool in
      // On iOS, CoreMotion retains 7 days of historical step counts in hardware automatically.
      return CMPedometer.isStepCountingAvailable()
    }

    Function("disableAndErase") { () in
      if self.liveActive {
        self.pedometer.stopUpdates()
        self.liveActive = false
      }
      UserDefaults.standard.removeObject(forKey: stepDaysStorageKey)
      UserDefaults.standard.removeObject(forKey: lastSampleKey)
    }
  }

  private func loadStoredDays() -> [[String: Any]] {
    guard let data = UserDefaults.standard.data(forKey: stepDaysStorageKey),
          let decoded = try? JSONSerialization.jsonObject(with: data) as? [[String: Any]]
    else { return [] }
    return decoded
  }

  private func upsertDay(_ day: [String: Any]) {
    guard let dateStr = day["date"] as? String else { return }
    var days = loadStoredDays().filter { ($0["date"] as? String) != dateStr }
    days.append(day)
    days.sort { ($0["date"] as? String ?? "") < ($1["date"] as? String ?? "") }
    if days.count > 30 {
      days = Array(days.suffix(30))
    }
    if let encoded = try? JSONSerialization.data(withJSONObject: days) {
      UserDefaults.standard.set(encoded, forKey: stepDaysStorageKey)
    }
  }
}
