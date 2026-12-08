package com.portabledevshell.android.ui.theme

import androidx.compose.material3.ColorScheme
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Typography
import androidx.compose.material3.darkColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.sp

// Restrained semantic dots/accents (never loud neon borders)
val StatusGreen = Color(0xFF6DD58C)
val StatusSky = Color(0xFF8AB4F8)
val StatusAmber = Color(0xFFF6C177)
val StatusRose = Color(0xFFEB6F92)

enum class AppThemeStyle(val label: String) {
    TOKYO("Slate"),
    EMERALD("Sage"),
    AMOLED("AMOLED"),
}

data class TerminalColorPalette(
    val id: String,
    val label: String,
    val backgroundArgb: Int,
    val foregroundArgb: Int,
    val cursorArgb: Int,
    val ansi16: IntArray,
) {
    val backgroundColor: Color get() = Color(backgroundArgb)
    val foregroundColor: Color get() = Color(foregroundArgb)
}

object TerminalPalettes {
    val TokyoNight = TerminalColorPalette(
        id = "tokyo_night",
        label = "Tokyo Night",
        backgroundArgb = 0xFF0E1117.toInt(),
        foregroundArgb = 0xFFC8D3F5.toInt(),
        cursorArgb = 0xFF7AA2F7.toInt(),
        ansi16 = intArrayOf(
            0xFF15161E.toInt(),
            0xFFF7768E.toInt(),
            0xFF9ECE6A.toInt(),
            0xFFE0AF68.toInt(),
            0xFF7AA2F7.toInt(),
            0xFFBB9AF7.toInt(),
            0xFF7DCFFF.toInt(),
            0xFFA9B1D6.toInt(),
            0xFF414868.toInt(),
            0xFFF7768E.toInt(),
            0xFF9ECE6A.toInt(),
            0xFFE0AF68.toInt(),
            0xFF7AA2F7.toInt(),
            0xFFBB9AF7.toInt(),
            0xFF7DCFFF.toInt(),
            0xFFC0CAF5.toInt(),
        ),
    )

    val CatppuccinMocha = TerminalColorPalette(
        id = "catppuccin",
        label = "Catppuccin",
        backgroundArgb = 0xFF11111B.toInt(),
        foregroundArgb = 0xFFCDD6F4.toInt(),
        cursorArgb = 0xFFF5E0DC.toInt(),
        ansi16 = intArrayOf(
            0xFF45475A.toInt(),
            0xFFF38BA8.toInt(),
            0xFFA6E3A1.toInt(),
            0xFFF9E2AF.toInt(),
            0xFF89B4FA.toInt(),
            0xFFF5C2E7.toInt(),
            0xFF94E2D5.toInt(),
            0xFFBAC2DE.toInt(),
            0xFF585B70.toInt(),
            0xFFF38BA8.toInt(),
            0xFFA6E3A1.toInt(),
            0xFFF9E2AF.toInt(),
            0xFF89B4FA.toInt(),
            0xFFF5C2E7.toInt(),
            0xFF94E2D5.toInt(),
            0xFFA6ADC8.toInt(),
        ),
    )

    val OledEmerald = TerminalColorPalette(
        id = "oled_emerald",
        label = "OLED Pure",
        backgroundArgb = 0xFF000000.toInt(),
        foregroundArgb = 0xFFE6EDF3.toInt(),
        cursorArgb = 0xFF6DD58C.toInt(),
        ansi16 = intArrayOf(
            0xFF161B22.toInt(),
            0xFFFF7B72.toInt(),
            0xFF56D364.toInt(),
            0xFFE3B341.toInt(),
            0xFF58A6FF.toInt(),
            0xFFBC8CFF.toInt(),
            0xFF39C5CF.toInt(),
            0xFFB1BAC4.toInt(),
            0xFF484F58.toInt(),
            0xFFFFA198.toInt(),
            0xFF7EE787.toInt(),
            0xFFF2CC60.toInt(),
            0xFF79C0FF.toInt(),
            0xFFD2A8FF.toInt(),
            0xFF56D4DD.toInt(),
            0xFFF0F6FC.toInt(),
        ),
    )

    val all: List<TerminalColorPalette> = listOf(TokyoNight, CatppuccinMocha, OledEmerald)
}

// Cohesive single-accent Material You dark schemes (no clashing rainbow secondary containers)
private val SlateDarkScheme: ColorScheme = darkColorScheme(
    primary = Color(0xFF9DC0F9),
    onPrimary = Color(0xFF0B254B),
    primaryContainer = Color(0xFF1E3250),
    onPrimaryContainer = Color(0xFFD6E4FF),
    secondary = Color(0xFFB5C4DB),
    onSecondary = Color(0xFF203046),
    secondaryContainer = Color(0xFF232B38),
    onSecondaryContainer = Color(0xFFD6E1F2),
    tertiary = Color(0xFF8CD3E8),
    onTertiary = Color(0xFF063543),
    tertiaryContainer = Color(0xFF1B3A45),
    onTertiaryContainer = Color(0xFFC8EEFA),
    background = Color(0xFF0F1218),
    onBackground = Color(0xFFE3E7F0),
    surface = Color(0xFF0F1218),
    onSurface = Color(0xFFE3E7F0),
    surfaceVariant = Color(0xFF232834),
    onSurfaceVariant = Color(0xFF9CA5B8),
    surfaceContainerLowest = Color(0xFF0A0C10),
    surfaceContainerLow = Color(0xFF13171F),
    surfaceContainer = Color(0xFF171C26),
    surfaceContainerHigh = Color(0xFF1E2431),
    surfaceContainerHighest = Color(0xFF272E3E),
    outline = Color(0xFF687185),
    outlineVariant = Color(0xFF2E3545),
    error = Color(0xFFF28B82),
    onError = Color(0xFF521310),
    errorContainer = Color(0xFF3A1D1F),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val SageDarkScheme: ColorScheme = darkColorScheme(
    primary = Color(0xFF95D5A8),
    onPrimary = Color(0xFF04381E),
    primaryContainer = Color(0xFF16432B),
    onPrimaryContainer = Color(0xFFB9F2C9),
    secondary = Color(0xFFB6CCB9),
    onSecondary = Color(0xFF223527),
    secondaryContainer = Color(0xFF222E26),
    onSecondaryContainer = Color(0xFFD1E8D4),
    tertiary = Color(0xFFA3CDDA),
    onTertiary = Color(0xFF023640),
    tertiaryContainer = Color(0xFF1E3E47),
    onTertiaryContainer = Color(0xFFBEEAF7),
    background = Color(0xFF0F1411),
    onBackground = Color(0xFFDFE5E0),
    surface = Color(0xFF0F1411),
    onSurface = Color(0xFFDFE5E0),
    surfaceVariant = Color(0xFF252D28),
    onSurfaceVariant = Color(0xFFA5B2A8),
    surfaceContainerLowest = Color(0xFF0A0E0B),
    surfaceContainerLow = Color(0xFF141916),
    surfaceContainer = Color(0xFF181F1B),
    surfaceContainerHigh = Color(0xFF202823),
    surfaceContainerHighest = Color(0xFF29332D),
    outline = Color(0xFF6E7A71),
    outlineVariant = Color(0xFF2E3932),
    error = Color(0xFFF28B82),
    onError = Color(0xFF521310),
    errorContainer = Color(0xFF3A1D1F),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val AmoledDarkScheme: ColorScheme = darkColorScheme(
    primary = Color(0xFF9DC0F9),
    onPrimary = Color(0xFF0B254B),
    primaryContainer = Color(0xFF1A2B45),
    onPrimaryContainer = Color(0xFFD6E4FF),
    secondary = Color(0xFFB5C4DB),
    onSecondary = Color(0xFF203046),
    secondaryContainer = Color(0xFF1B2028),
    onSecondaryContainer = Color(0xFFD6E1F2),
    tertiary = Color(0xFF8CD3E8),
    onTertiary = Color(0xFF063543),
    tertiaryContainer = Color(0xFF17313A),
    onTertiaryContainer = Color(0xFFC8EEFA),
    background = Color(0xFF000000),
    onBackground = Color(0xFFE8ECF2),
    surface = Color(0xFF000000),
    onSurface = Color(0xFFE8ECF2),
    surfaceVariant = Color(0xFF1A1E24),
    onSurfaceVariant = Color(0xFF98A2B0),
    surfaceContainerLowest = Color(0xFF000000),
    surfaceContainerLow = Color(0xFF0A0C0F),
    surfaceContainer = Color(0xFF111419),
    surfaceContainerHigh = Color(0xFF181D24),
    surfaceContainerHighest = Color(0xFF222831),
    outline = Color(0xFF5E6775),
    outlineVariant = Color(0xFF242B34),
    error = Color(0xFFF28B82),
    onError = Color(0xFF521310),
    errorContainer = Color(0xFF35191B),
    onErrorContainer = Color(0xFFFFDAD6),
)

private val DevShellTypography = Typography(
    headlineSmall = TextStyle(
        fontWeight = FontWeight.Bold,
        fontSize = 22.sp,
        lineHeight = 28.sp,
        letterSpacing = (-0.3).sp,
    ),
    titleLarge = TextStyle(
        fontWeight = FontWeight.Bold,
        fontSize = 18.sp,
        lineHeight = 24.sp,
        letterSpacing = (-0.2).sp,
    ),
    titleMedium = TextStyle(
        fontWeight = FontWeight.SemiBold,
        fontSize = 15.sp,
        lineHeight = 21.sp,
    ),
    labelLarge = TextStyle(
        fontWeight = FontWeight.SemiBold,
        fontSize = 13.sp,
        lineHeight = 18.sp,
    ),
    labelSmall = TextStyle(
        fontWeight = FontWeight.SemiBold,
        fontSize = 11.sp,
        lineHeight = 14.sp,
        letterSpacing = 0.5.sp,
    ),
)

@Composable
fun DevShellTheme(
    style: AppThemeStyle = AppThemeStyle.TOKYO,
    content: @Composable () -> Unit,
) {
    val scheme = when (style) {
        AppThemeStyle.EMERALD -> SageDarkScheme
        AppThemeStyle.TOKYO -> SlateDarkScheme
        AppThemeStyle.AMOLED -> AmoledDarkScheme
    }
    MaterialTheme(
        colorScheme = scheme,
        typography = DevShellTypography,
        content = content,
    )
}
