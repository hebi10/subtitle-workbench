package com.haebi.subtitle;

import android.content.Context;
import android.os.Build;
import android.content.res.ColorStateList;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Canvas;
import android.graphics.Paint;
import android.graphics.Rect;
import android.graphics.RectF;
import android.graphics.ColorFilter;
import android.graphics.PixelFormat;
import android.graphics.drawable.Drawable;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.StateListDrawable;
import android.widget.Button;
import android.widget.ProgressBar;
import android.widget.Spinner;
import android.widget.TextView;
import android.widget.LinearLayout;
import android.view.Gravity;
import android.view.View;

/** Editorial Studio colors follow the Android system night mode. */
final class NativeDesignSystem {
    private static final int DAY_CANVAS = Color.rgb(245, 245, 245);
    private static final int DAY_SURFACE = Color.WHITE;
    private static final int DAY_INK = Color.rgb(23, 23, 23);
    private static final int DAY_MUTED = Color.rgb(98, 98, 98);
    private static final int DAY_BORDER = Color.rgb(216, 216, 216);
    private static final int NIGHT_CANVAS = Color.rgb(20, 20, 20);
    private static final int NIGHT_SURFACE = Color.rgb(36, 36, 36);
    private static final int NIGHT_INK = Color.rgb(242, 242, 242);
    private static final int NIGHT_MUTED = Color.rgb(173, 173, 173);
    private static final int NIGHT_BORDER = Color.rgb(65, 65, 65);

    // Shared editorial sizing; native text sizes remain scalable SP.
    static final int SPACE_SMALL_DP = 8;
    static final int SPACE_STANDARD_DP = 16;
    static final int SECTION_TITLE_SP = 18;
    static final int BODY_SP = 16;
    static final int CAPTION_SP = 13;
    static final int CONTROL_MIN_HEIGHT_DP = 52;

    private NativeDesignSystem() {}

    static boolean isDark(Context context) {
        return (context.getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK)
                == Configuration.UI_MODE_NIGHT_YES;
    }

    static int canvas(Context context) { return isDark(context) ? NIGHT_CANVAS : DAY_CANVAS; }
    static int paper(Context context) { return isDark(context) ? NIGHT_SURFACE : DAY_SURFACE; }
    static int ink(Context context) { return isDark(context) ? NIGHT_INK : DAY_INK; }
    static int muted(Context context) { return isDark(context) ? NIGHT_MUTED : DAY_MUTED; }
    static int line(Context context) { return isDark(context) ? NIGHT_BORDER : DAY_BORDER; }
    static int onAction(Context context) { return isDark(context) ? DAY_INK : DAY_SURFACE; }

    private static int dp(float density, int value) { return Math.round(density * value); }

    static GradientDrawable surface(int fill, int stroke, float density) {
        GradientDrawable shape = new GradientDrawable();
        shape.setShape(GradientDrawable.RECTANGLE);
        shape.setColor(fill);
        shape.setCornerRadius(0f);
        shape.setStroke(Math.max(1, dp(density, 1)), stroke);
        return shape;
    }

    static void button(Button view, boolean primary, float density) {
        Context context = view.getContext();
        view.setAllCaps(false);
        view.setTextSize(15);
        view.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        int activeInk = primary ? onAction(context) : ink(context);
        ColorStateList textColors = new ColorStateList(
                new int[][] { new int[] { -android.R.attr.state_enabled }, new int[] {} },
                new int[] { muted(context), activeInk });
        StateListDrawable backgrounds = new StateListDrawable();
        backgrounds.addState(new int[] { -android.R.attr.state_enabled },
                surface(isDark(context) ? Color.rgb(48, 48, 48) : Color.rgb(234, 234, 234), line(context), density));
        backgrounds.addState(new int[] {},
                surface(primary ? ink(context) : paper(context), primary ? ink(context) : line(context), density));
        view.setBackgroundTintList(null);
        view.setTextColor(textColors);
        view.setBackground(backgrounds);
        view.setElevation(0f);
        view.setMinHeight(dp(density, CONTROL_MIN_HEIGHT_DP));
        view.setPadding(dp(density, 12), dp(density, 10), dp(density, 12), dp(density, 10));
    }

    /** A microphone-shaped primary action, retaining the original accessible button label. */
    static void microphoneAction(Button view, float density) {
        Context context = view.getContext();
        Drawable mark = new Drawable() {
            private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
            @Override public void draw(Canvas canvas) {
                Rect b = getBounds();
                float centerX = b.exactCenterX(), centerY = b.exactCenterY();
                float radius = Math.min(b.width(), b.height()) / 2f - 2f;
                if (radius <= 0f) return;
                paint.setStyle(Paint.Style.FILL);
                paint.setColor(view.isEnabled() ? ink(context) : muted(context));
                canvas.drawCircle(centerX, centerY, radius, paint);
                paint.setColor(onAction(context));
                float unit = radius / 24f;
                canvas.drawRoundRect(new RectF(centerX - 4 * unit, centerY - 13 * unit,
                        centerX + 4 * unit, centerY + 4 * unit), 4 * unit, 4 * unit, paint);
                paint.setStyle(Paint.Style.STROKE);
                paint.setStrokeWidth(2 * unit);
                paint.setStrokeCap(Paint.Cap.ROUND);
                canvas.drawArc(new RectF(centerX - 9 * unit, centerY - 8 * unit,
                        centerX + 9 * unit, centerY + 9 * unit), 0, 180, false, paint);
                canvas.drawLine(centerX, centerY + 9 * unit, centerX, centerY + 14 * unit, paint);
                canvas.drawLine(centerX - 6 * unit, centerY + 14 * unit, centerX + 6 * unit, centerY + 14 * unit, paint);
            }
            @Override public void setAlpha(int alpha) { paint.setAlpha(alpha); }
            @Override public void setColorFilter(ColorFilter filter) { paint.setColorFilter(filter); }
            @Override public int getOpacity() { return PixelFormat.TRANSLUCENT; }
            @Override public boolean isStateful() { return true; }
            @Override protected boolean onStateChange(int[] state) { invalidateSelf(); return true; }
        };
        int size = dp(density, 64);
        mark.setBounds(0, 0, size, size);
        // Use a normal secondary surface for the clickable area; the record circle is
        // the single prominent pictogram, and the button's enabled state still governs.
        button(view, false, density);
        view.setCompoundDrawables(null, mark, null, null);
        view.setCompoundDrawablePadding(dp(density, 6));
        view.setGravity(android.view.Gravity.CENTER);
        view.setMinHeight(dp(density, 106));
        view.setPadding(dp(density, 8), dp(density, 10), dp(density, 8), dp(density, 10));
    }

    /** Group existing actions without changing their handlers, labels, or availability. */
    static void pairActions(LinearLayout parent, Button first, Button second, float density) {
        Context context = parent.getContext();
        int index = parent.indexOfChild(first);
        if (index < 0 || parent.indexOfChild(second) != index + 1) {
            throw new IllegalArgumentException("Actions must be adjacent in the same section");
        }
        parent.removeView(second);
        parent.removeView(first);
        LinearLayout row = new LinearLayout(context);
        // At large font sizes keep a single column so Korean labels never clip.
        boolean horizontal = context.getResources().getConfiguration().screenWidthDp >= 360
                && context.getResources().getConfiguration().fontScale <= 1.15f;
        row.setOrientation(horizontal ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        LinearLayout.LayoutParams outer = new LinearLayout.LayoutParams(-1, -2);
        outer.topMargin = dp(density, 6);
        parent.addView(row, index, outer);
        LinearLayout.LayoutParams a = horizontal ? new LinearLayout.LayoutParams(0, -2, 1f)
                : new LinearLayout.LayoutParams(-1, -2);
        LinearLayout.LayoutParams b = horizontal ? new LinearLayout.LayoutParams(0, -2, 1f)
                : new LinearLayout.LayoutParams(-1, -2);
        if (horizontal) b.setMarginStart(dp(density, 6)); else b.topMargin = dp(density, 6);
        first.setGravity(android.view.Gravity.CENTER);
        second.setGravity(android.view.Gravity.CENTER);
        row.addView(first, a);
        row.addView(second, b);
    }

    static void text(TextView view, int size, boolean strong, float density) {
        Context context = view.getContext();
        view.setTextSize(size);
        view.setTextColor(strong ? ink(context) : muted(context));
        view.setTypeface(Typeface.DEFAULT, strong ? Typeface.BOLD : Typeface.NORMAL);
        view.setLineSpacing(dp(density, 2), 1f);
        view.setPadding(0, dp(density, 5), 0, dp(density, 6));
    }

    static void surfaceText(TextView view, float density) {
        Context context = view.getContext();
        view.setBackground(surface(paper(context), line(context), density));
        view.setElevation(0f);
        view.setMinHeight(dp(density, 52));
        view.setPadding(dp(density, 12), dp(density, 8), dp(density, 12), dp(density, 8));
    }

    static void language(Spinner spinner, float density) {
        spinner.setMinimumHeight(dp(density, CONTROL_MIN_HEIGHT_DP));
        spinner.setPadding(dp(density, 12), 0, dp(density, 12), 0);
        spinner.setBackgroundTintList(ColorStateList.valueOf(ink(spinner.getContext())));
    }
    static int soft(Context context) {
        return isDark(context) ? Color.rgb(48, 48, 48) : Color.rgb(240, 240, 240);
    }
    private static TextView line(LinearLayout parent, String value, int size, boolean strong, float density) {
        TextView label = new TextView(parent.getContext());
        label.setText(value);
        text(label, size, strong, density);
        parent.addView(label, new LinearLayout.LayoutParams(-1, -2));
        return label;
    }
    static void header(LinearLayout root, String kicker, String title, String description, float density) {
        // The Korean title and workflow already establish context; no redundant English eyebrow.
        TextView heading = line(root, title, 20, true, density);
        heading.setPadding(0, 0, 0, dp(density, 6));
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        TextView intro = line(root, description, 14, false, density);
        intro.setPadding(0, 0, 0, dp(density, 8));
    }
    static LinearLayout section(LinearLayout parent, String index, String title, float density) {
        Context context = parent.getContext();
        LinearLayout group = new LinearLayout(context);
        group.setOrientation(LinearLayout.VERTICAL);
        group.setBackground(surface(paper(context), line(context), density));
        group.setPadding(dp(density, 12), dp(density, 9), dp(density, 12), dp(density, 10));
        group.setElevation(0f);
        group.setTag("editorial-section:" + index);
        LinearLayout.LayoutParams layout = new LinearLayout.LayoutParams(-1, -2);
        layout.topMargin = dp(density, 8);
        parent.addView(group, layout);
        // Preserve the section tag and accessible heading without a repeated English kicker.
        TextView heading = line(group, title, 17, true, density);
        heading.setPadding(0, 0, 0, dp(density, 4));
        if (Build.VERSION.SDK_INT >= 28) heading.setAccessibilityHeading(true);
        return group;
    }
    /**
     * Native recognition activities share the same preparation → recognition → result
     * hierarchy. These are informative labels, not action buttons.
     */
    static LinearLayout workflow(LinearLayout parent, float density, String first, String second, String third) {
        LinearLayout row = new LinearLayout(parent.getContext());
        row.setOrientation(LinearLayout.HORIZONTAL);
        row.setTag("editorial-native-workflow");
        LinearLayout.LayoutParams placement = new LinearLayout.LayoutParams(-1, -2);
        placement.topMargin = dp(density, 6);
        placement.bottomMargin = dp(density, 8);
        parent.addView(row, placement);
        String[] labels = { first, second, third };
        for (int index = 0; index < labels.length; index++) {
            TextView stage = new TextView(parent.getContext());
            stage.setText((index + 1) + " · " + labels[index]);
            stage.setTag("editorial-native-step-" + index);
            stage.setTextSize(12);
            stage.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
            stage.setGravity(android.view.Gravity.CENTER);
            stage.setMinHeight(dp(density, 48));
            stage.setPadding(dp(density, 6), dp(density, 8), dp(density, 6), dp(density, 8));
            LinearLayout.LayoutParams item = new LinearLayout.LayoutParams(0, -2, 1f);
            if (index > 0) item.leftMargin = dp(density, 6);
            row.addView(stage, item);
        }
        setWorkflowStep(row, 0, density);
        return row;
    }

    static void setWorkflowStep(LinearLayout workflow, int selected, float density) {
        if (workflow == null) return;
        Context context = workflow.getContext();
        int current = Math.min(2, Math.max(0, selected));
        for (int index = 0; index < workflow.getChildCount(); index++) {
            View child = workflow.getChildAt(index);
            if (!(child instanceof TextView)) continue;
            TextView stage = (TextView) child;
            boolean active = index == current;
            boolean passed = index < current;
            int fill = active ? ink(context) : passed ? soft(context) : paper(context);
            stage.setBackground(surface(fill, line(context), density));
            stage.setTextColor(active ? onAction(context) : passed ? ink(context) : muted(context));
            stage.setContentDescription((index + 1) + "단계 " +
                    stage.getText().toString().substring(4) + " · " +
                    (active ? "현재 단계" : passed ? "지난 단계" : "다음 단계"));
        }
    }

    static TextView helpDisclosure(LinearLayout parent, String label, String content, float density) {
        Context context = parent.getContext();
        Button toggle = new Button(context);
        button(toggle, false, density);
        toggle.setText(label + " 보기");
        toggle.setTextSize(13);
        LinearLayout.LayoutParams control = new LinearLayout.LayoutParams(-1, -2);
        control.topMargin = dp(density, 6);
        parent.addView(toggle, control);

        TextView detail = new TextView(context);
        text(detail, 13, false, density);
        detail.setText(content);
        detail.setTextColor(ink(context));
        detail.setBackground(surface(soft(context), line(context), density));
        detail.setPadding(dp(density, 12), dp(density, 10), dp(density, 12), dp(density, 10));
        detail.setVisibility(View.GONE);
        detail.setTag("editorial-native-help:" + label);
        LinearLayout.LayoutParams help = new LinearLayout.LayoutParams(-1, -2);
        help.topMargin = dp(density, 6);
        parent.addView(detail, help);
        toggle.setOnClickListener(v -> {
            boolean show = detail.getVisibility() != View.VISIBLE;
            detail.setVisibility(show ? View.VISIBLE : View.GONE);
            toggle.setText(label + (show ? " 접기" : " 보기"));
            toggle.setContentDescription(label + (show ? " 접기" : " 보기"));
        });
        return detail;
    }

    static void statusPanel(TextView view, float density) {
        Context context = view.getContext();
        surfaceText(view, density);
        view.setBackground(surface(soft(context), line(context), density));
        view.setTextColor(ink(context));
        view.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
    }
    // Optional state variant; callers must still provide an accessible text label.
    static void statusPanel(TextView view, String state, float density) {
        statusPanel(view, density);
        Context context = view.getContext();
        boolean error = "error".equals(state);
        int border = error
                ? (isDark(context) ? Color.rgb(166, 95, 108) : Color.rgb(220, 158, 170))
                : line(context);
        int fill = error
                ? (isDark(context) ? Color.rgb(58, 36, 42) : Color.rgb(255, 241, 242))
                : soft(context);
        view.setBackground(surface(fill, border, density));
    }

    static final class RecognitionStatus extends LinearLayout {
        private final ProgressBar progress;
        private final TextView message;

        RecognitionStatus(LinearLayout parent, String initialMessage, float density) {
            super(parent.getContext());
            Context context = getContext();
            setOrientation(HORIZONTAL);
            setGravity(Gravity.CENTER_VERTICAL);
            setMinimumHeight(dp(density, CONTROL_MIN_HEIGHT_DP));
            setPadding(dp(density, 12), dp(density, 8), dp(density, 12), dp(density, 8));
            setBackground(surface(soft(context), line(context), density));

            progress = new ProgressBar(context, null, android.R.attr.progressBarStyleSmall);
            progress.setTag("editorial-microphone-progress");
            progress.setIndeterminate(true);
            progress.setIndeterminateTintList(ColorStateList.valueOf(ink(context)));
            progress.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
            LayoutParams indicator = new LayoutParams(dp(density, 18), dp(density, 18));
            indicator.setMarginEnd(dp(density, SPACE_SMALL_DP));
            addView(progress, indicator);

            message = new TextView(context);
            text(message, 14, false, density);
            message.setPadding(0, 0, 0, 0);
            message.setTextColor(ink(context));
            message.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            addView(message, new LayoutParams(0, -2, 1f));
            show(initialMessage, false);
            parent.addView(this, new LayoutParams(-1, -2));
        }

        void show(String text, boolean busy) {
            message.setText(text);
            progress.setVisibility(busy ? View.VISIBLE : View.GONE);
        }

        void hideProgress() { progress.setVisibility(View.GONE); }
    }

    static void transcriptPanel(TextView view, float density) {
        Context context = view.getContext();
        surfaceText(view, density);
        view.setBackground(surface(soft(context), line(context), density));
        view.setTextColor(ink(context));
        view.setMinHeight(dp(density, 72));
        view.setTextIsSelectable(true);
    }

}
