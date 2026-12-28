package com.learnapp.interview;

import android.graphics.Color;
import android.os.Bundle;

import androidx.activity.EdgeToEdge;
import androidx.activity.SystemBarStyle;

import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        /* edge-to-edge：WebView 铺满整屏（含状态栏/导航栏区域），系统栏不再是"外部黑边"，
           页面背景与内容直接画进去 —— 深浅主题下都自然衔接。
           scrim 传透明：系统栏底色由页面自己绘制（index.html 各处 env(safe-area-inset-*) 负责让位）。
           初始图标用 SystemBarStyle.auto：跟随系统深浅，与 styles.xml 的 startupWindowBg / startupLightBars
           （首帧前窗口底色跟系统）保持一致；写死 dark 会在浅色系统的启动阶段留下“浅底 + 白图标”的不可见状态栏。
           运行期由 Web 侧 SafeArea.setSystemBarsStyle 按“应用主题”接管（见 index.html 的 applyTheme）。 */
        EdgeToEdge.enable(
            this,
            SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT),
            SystemBarStyle.auto(Color.TRANSPARENT, Color.TRANSPARENT)
        );
    }
}
