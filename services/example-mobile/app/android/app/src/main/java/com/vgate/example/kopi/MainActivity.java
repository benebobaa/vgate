package com.vgate.example.kopi;

import android.app.Activity;
import android.graphics.Color;
import android.graphics.Typeface;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/**
 * Kopi, a coffee-ordering screen: three drinks with prices in Rupiah, plus and minus per drink, a total and a Pay
 * button that shows a confirmation. Plain android.app.Activity, no AndroidX, no layout files: the whole screen is
 * built here so the app has no dependencies beyond the platform.
 *
 * Every tappable control carries a contentDescription and is at least 56 dp on both sides (the gate wants 48 dp).
 * The iOS app (app/ios) has the same screen and the same labels, so one set of Maestro flows drives both.
 */
public class MainActivity extends Activity {

    private static final String[] NAMES = {"Kopi Tubruk", "Kopi Susu", "Es Kopi Gula Aren"};
    private static final int[] PRICES = {18000, 25000, 28000};
    private static final int TARGET_DP = 56;

    private final int[] quantities = new int[NAMES.length];
    private final TextView[] quantityViews = new TextView[NAMES.length];
    private final Button[] minusButtons = new Button[NAMES.length];
    private TextView totalView;
    private Button payButton;
    private TextView confirmationView;
    private Button newOrderButton;
    private float density;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        density = getResources().getDisplayMetrics().density;

        ScrollView scroll = new ScrollView(this);
        scroll.setBackgroundColor(Color.WHITE);
        scroll.setFillViewport(true);

        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setPadding(dp(16), dp(24), dp(16), dp(16));
        scroll.addView(root, new ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        TextView title = new TextView(this);
        title.setText("Kopi");
        title.setTextSize(28);
        title.setTypeface(Typeface.DEFAULT_BOLD);
        title.setTextColor(Color.BLACK);
        root.addView(title);

        TextView subtitle = new TextView(this);
        subtitle.setText("Choose your drinks");
        subtitle.setTextSize(16);
        subtitle.setTextColor(Color.DKGRAY);
        subtitle.setPadding(0, 0, 0, dp(16));
        root.addView(subtitle);

        for (int i = 0; i < NAMES.length; i++) {
            root.addView(drinkRow(i));
        }

        totalView = new TextView(this);
        totalView.setTextSize(22);
        totalView.setTypeface(Typeface.DEFAULT_BOLD);
        totalView.setTextColor(Color.BLACK);
        totalView.setPadding(0, dp(24), 0, dp(16));
        root.addView(totalView);

        payButton = new Button(this);
        payButton.setText("Pay");
        payButton.setContentDescription("Pay");
        payButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                pay();
            }
        });
        root.addView(payButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(TARGET_DP)));

        confirmationView = new TextView(this);
        confirmationView.setTextSize(18);
        confirmationView.setTextColor(Color.BLACK);
        confirmationView.setPadding(0, dp(24), 0, dp(16));
        confirmationView.setVisibility(View.GONE);
        root.addView(confirmationView);

        newOrderButton = new Button(this);
        newOrderButton.setText("New order");
        newOrderButton.setContentDescription("New order");
        newOrderButton.setVisibility(View.GONE);
        newOrderButton.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                newOrder();
            }
        });
        root.addView(newOrderButton, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(TARGET_DP)));

        setContentView(scroll);
        render();
    }

    private LinearLayout drinkRow(final int index) {
        LinearLayout row = new LinearLayout(this);
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setPadding(0, dp(8), 0, dp(8));

        LinearLayout label = new LinearLayout(this);
        label.setOrientation(LinearLayout.VERTICAL);
        TextView name = new TextView(this);
        name.setText(NAMES[index]);
        name.setTextSize(18);
        name.setTextColor(Color.BLACK);
        label.addView(name);
        TextView price = new TextView(this);
        price.setText(rupiah(PRICES[index]));
        price.setTextSize(16);
        price.setTextColor(Color.DKGRAY);
        label.addView(price);
        row.addView(label, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f));

        Button minus = stepper("−", "Remove " + NAMES[index]);
        minus.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                change(index, -1);
            }
        });
        minusButtons[index] = minus;
        row.addView(minus, new LinearLayout.LayoutParams(dp(TARGET_DP), dp(TARGET_DP)));

        TextView quantity = new TextView(this);
        quantity.setTextSize(20);
        quantity.setTextColor(Color.BLACK);
        quantity.setGravity(Gravity.CENTER);
        quantityViews[index] = quantity;
        row.addView(quantity, new LinearLayout.LayoutParams(dp(40), ViewGroup.LayoutParams.WRAP_CONTENT));

        Button plus = stepper("+", "Add " + NAMES[index]);
        plus.setOnClickListener(new View.OnClickListener() {
            @Override
            public void onClick(View v) {
                change(index, 1);
            }
        });
        row.addView(plus, new LinearLayout.LayoutParams(dp(TARGET_DP), dp(TARGET_DP)));

        return row;
    }

    private Button stepper(String text, String description) {
        Button button = new Button(this);
        button.setText(text);
        button.setContentDescription(description);
        button.setTextSize(22);
        button.setMinWidth(0);
        button.setMinimumWidth(0);
        button.setMinHeight(0);
        button.setMinimumHeight(0);
        button.setPadding(0, 0, 0, 0);
        return button;
    }

    private void change(int index, int delta) {
        quantities[index] = Math.max(0, quantities[index] + delta);
        confirmationView.setVisibility(View.GONE);
        newOrderButton.setVisibility(View.GONE);
        render();
    }

    private void pay() {
        int total = total();
        if (total == 0) {
            confirmationView.setText("Your order is empty. Add a drink first.");
        } else {
            confirmationView.setText("Order confirmed. Paid " + rupiah(total) + ". Thank you!");
            newOrderButton.setVisibility(View.VISIBLE);
        }
        confirmationView.setVisibility(View.VISIBLE);
    }

    private void newOrder() {
        for (int i = 0; i < quantities.length; i++) {
            quantities[i] = 0;
        }
        confirmationView.setVisibility(View.GONE);
        newOrderButton.setVisibility(View.GONE);
        render();
    }

    private void render() {
        for (int i = 0; i < NAMES.length; i++) {
            quantityViews[i].setText(String.valueOf(quantities[i]));
            minusButtons[i].setEnabled(quantities[i] > 0);
        }
        totalView.setText("Total: " + rupiah(total()));
    }

    private int total() {
        int sum = 0;
        for (int i = 0; i < NAMES.length; i++) {
            sum += quantities[i] * PRICES[i];
        }
        return sum;
    }

    /** 25000 -> "Rp 25.000": grouped by hand, so the text never depends on the device's locale. */
    static String rupiah(int amount) {
        String digits = String.valueOf(amount);
        StringBuilder out = new StringBuilder();
        for (int i = 0; i < digits.length(); i++) {
            if (i > 0 && (digits.length() - i) % 3 == 0) {
                out.append('.');
            }
            out.append(digits.charAt(i));
        }
        return "Rp " + out;
    }

    private int dp(int value) {
        return Math.round(value * density);
    }
}
