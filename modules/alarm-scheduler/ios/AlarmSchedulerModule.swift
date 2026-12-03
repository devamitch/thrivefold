import ExpoModulesCore
import UserNotifications

private let alarmIdentifierPrefix = "thrivefold.alarm."

public class AlarmSchedulerModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AlarmScheduler")

    AsyncFunction("canScheduleExactAlarms") { (promise: Promise) in
      UNUserNotificationCenter.current().getNotificationSettings { settings in
        let allowed = settings.authorizationStatus == .authorized ||
          settings.authorizationStatus == .provisional ||
          settings.authorizationStatus == .ephemeral
        promise.resolve(allowed)
      }
    }

    AsyncFunction("requestExactAlarmPermission") { (promise: Promise) in
      UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, _ in
        promise.resolve(granted)
      }
    }

    AsyncFunction("syncAlarms") { (alarms: [[String: Any]], promise: Promise) in
      let center = UNUserNotificationCenter.current()
      center.getPendingNotificationRequests { existing in
        let toRemove = existing
          .map { $0.identifier }
          .filter { $0.hasPrefix(alarmIdentifierPrefix) }
        if !toRemove.isEmpty {
          center.removePendingNotificationRequests(withIdentifiers: toRemove)
        }

        let group = DispatchGroup()
        var allSucceeded = true

        for item in alarms {
          guard
            let id = item["id"] as? String,
            let enabled = item["enabled"] as? Bool,
            enabled,
            let time = item["time"] as? String
          else { continue }

          let parts = time.split(separator: ":")
          guard parts.count == 2,
                let hour = Int(parts[0]),
                let minute = Int(parts[1])
          else { continue }

          let title = (item["title"] as? String) ?? "Thrivefold Reminder"
          let days = (item["days"] as? [Int]) ?? []

          let content = UNMutableNotificationContent()
          content.title = title
          content.body = "Time for your scheduled Thrivefold routine."
          content.sound = .default

          if days.isEmpty {
            var components = DateComponents()
            components.hour = hour
            components.minute = minute
            let trigger = UNCalendarNotificationTrigger(dateMatching: components, repeats: true)
            let req = UNNotificationRequest(
              identifier: "\(alarmIdentifierPrefix)\(id).daily",
              content: content,
              trigger: trigger
            )
            group.enter()
            center.add(req) { error in
              if error != nil { allSucceeded = false }
              group.leave()
            }
          } else {
            for day in days {
              // Input: 1=Mon..7=Sun; Apple weekday: 1=Sun, 2=Mon..7=Sat
              let appleWeekday = (day % 7) + 1
              var components = DateComponents()
              components.weekday = appleWeekday
              components.hour = hour
              components.minute = minute
              let trigger = UNCalendarNotificationTrigger(dateMatching: components, repeats: true)
              let req = UNNotificationRequest(
                identifier: "\(alarmIdentifierPrefix)\(id).d\(day)",
                content: content,
                trigger: trigger
              )
              group.enter()
              center.add(req) { error in
                if error != nil { allSucceeded = false }
                group.leave()
              }
            }
          }
        }

        group.notify(queue: .main) {
          promise.resolve(allSucceeded)
        }
      }
    }

    AsyncFunction("cancelAlarm") { (id: String, promise: Promise) in
      let center = UNUserNotificationCenter.current()
      let prefix = "\(alarmIdentifierPrefix)\(id)."
      center.getPendingNotificationRequests { existing in
        let matches = existing.map { $0.identifier }.filter { $0.hasPrefix(prefix) }
        if !matches.isEmpty {
          center.removePendingNotificationRequests(withIdentifiers: matches)
        }
        promise.resolve(true)
      }
    }
  }
}
