import Foundation

@propertyWrapper
struct UserDefault<T> {
    let key: String
    let defaultValue: T

    var wrappedValue: T {
        get { UserDefaults.standard.object(forKey: key) as? T ?? defaultValue }
        set { UserDefaults.standard.set(newValue, forKey: key) }
    }
}

/// App preferences, backed by UserDefaults. All reads/writes are on the main thread.
@MainActor
enum Preferences {
    enum Key {
        static let launchAtLogin = "launchAtLogin"
        static let startServerOnLaunch = "startServerOnLaunch"
        static let notificationsEnabled = "notificationsEnabled"
        static let hideDockIcon = "hideDockIcon"
        static let checkForUpdatesAutomatically = "checkForUpdatesAutomatically"
    }

    @UserDefault(key: Key.launchAtLogin, defaultValue: false) static var launchAtLogin
    @UserDefault(key: Key.startServerOnLaunch, defaultValue: false) static var startServerOnLaunch
    @UserDefault(key: Key.notificationsEnabled, defaultValue: true) static var notificationsEnabled
    @UserDefault(key: Key.hideDockIcon, defaultValue: false) static var hideDockIcon
    @UserDefault(key: Key.checkForUpdatesAutomatically, defaultValue: true) static var checkForUpdatesAutomatically
}
