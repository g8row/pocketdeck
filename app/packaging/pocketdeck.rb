cask "pocketdeck" do
  arch arm: "aarch64", intel: "x64"

  version "0.1.0"
  sha256 arm:   :no_check,
         intel: :no_check

  url "https://github.com/g8row/pocketdeck/releases/download/v#{version}/PocketDeck_#{version}_#{arch}.dmg"
  name "PocketDeck"
  desc "Lightweight statusbar companion and customizer for the PocketDeck desk display"
  homepage "https://github.com/g8row/pocketdeck"

  depends_on macos: ">= :monterey"

  app "PocketDeck.app"

  zap trash: [
    "~/Library/Application Support/PocketDeck",
    "~/Library/Caches/xyz.g8row.pocketdeck",
    "~/Library/Preferences/xyz.g8row.pocketdeck.plist",
    "~/Library/LaunchAgents/xyz.g8row.pocketdeck.plist",
  ]
end
