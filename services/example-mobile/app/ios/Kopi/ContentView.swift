import SwiftUI

/// One drink on the menu. Prices are whole Rupiah.
struct Drink: Identifiable {
    let name: String
    let price: Int
    var id: String { name }
}

/// 25000 -> "Rp 25.000": grouped by hand, so the text never depends on the device's locale.
func rupiah(_ amount: Int) -> String {
    let digits = Array(String(amount))
    var out = ""
    for (index, digit) in digits.enumerated() {
        if index > 0 && (digits.count - index) % 3 == 0 { out.append(".") }
        out.append(digit)
    }
    return "Rp \(out)"
}

/// Kopi, a coffee-ordering screen: three drinks with prices in Rupiah, plus and minus per drink, a total and a Pay
/// button that shows a confirmation. The Android app (app/android) has the same screen and the same accessibility
/// labels, so one set of Maestro flows drives both. Every tappable control has a label and is at least 56 pt on both
/// sides (the gate wants 44 pt).
struct ContentView: View {
    private static let drinks = [
        Drink(name: "Kopi Tubruk", price: 18000),
        Drink(name: "Kopi Susu", price: 25000),
        Drink(name: "Es Kopi Gula Aren", price: 28000),
    ]
    private static let target: CGFloat = 56

    @State private var quantities: [String: Int] = [:]
    @State private var confirmation: String?

    private var total: Int {
        Self.drinks.reduce(0) { $0 + $1.price * (quantities[$1.name] ?? 0) }
    }

    var body: some View {
        ScrollView {
            VStack(alignment: .leading, spacing: 0) {
                Text("Kopi")
                    .font(.system(size: 28, weight: .bold))
                    .accessibilityAddTraits(.isHeader)
                Text("Choose your drinks")
                    .font(.system(size: 16))
                    .foregroundColor(.secondary)
                    .padding(.bottom, 16)

                ForEach(Self.drinks) { drink in
                    row(drink)
                }

                Text("Total: \(rupiah(total))")
                    .font(.system(size: 22, weight: .bold))
                    .padding(.top, 24)
                    .padding(.bottom, 16)

                Button(action: pay) {
                    Text("Pay")
                        .frame(maxWidth: .infinity, minHeight: Self.target)
                }
                .buttonStyle(.borderedProminent)
                .accessibilityLabel("Pay")

                if let confirmation {
                    Text(confirmation)
                        .font(.system(size: 18))
                        .padding(.top, 24)
                        .padding(.bottom, 16)
                    if total > 0 {
                        Button(action: newOrder) {
                            Text("New order")
                                .frame(maxWidth: .infinity, minHeight: Self.target)
                        }
                        .buttonStyle(.bordered)
                        .accessibilityLabel("New order")
                    }
                }
            }
            .padding(.horizontal, 16)
            .padding(.top, 24)
            .padding(.bottom, 16)
        }
    }

    private func row(_ drink: Drink) -> some View {
        let quantity = quantities[drink.name] ?? 0
        return HStack(spacing: 0) {
            VStack(alignment: .leading, spacing: 0) {
                Text(drink.name).font(.system(size: 18))
                Text(rupiah(drink.price)).font(.system(size: 16)).foregroundColor(.secondary)
            }
            Spacer()
            Button(action: { change(drink, -1) }) {
                Text("\u{2212}")
                    .font(.system(size: 22))
                    .frame(width: Self.target, height: Self.target)
            }
            .buttonStyle(.bordered)
            .disabled(quantity == 0)
            .accessibilityLabel("Remove \(drink.name)")
            Text("\(quantity)")
                .font(.system(size: 20))
                .frame(width: 40)
            Button(action: { change(drink, 1) }) {
                Text("+")
                    .font(.system(size: 22))
                    .frame(width: Self.target, height: Self.target)
            }
            .buttonStyle(.bordered)
            .accessibilityLabel("Add \(drink.name)")
        }
        .padding(.vertical, 8)
    }

    private func change(_ drink: Drink, _ delta: Int) {
        quantities[drink.name] = max(0, (quantities[drink.name] ?? 0) + delta)
        confirmation = nil
    }

    private func pay() {
        let amount = total
        confirmation = amount == 0
            ? "Your order is empty. Add a drink first."
            : "Order confirmed. Paid \(rupiah(amount)). Thank you!"
    }

    private func newOrder() {
        quantities = [:]
        confirmation = nil
    }
}
