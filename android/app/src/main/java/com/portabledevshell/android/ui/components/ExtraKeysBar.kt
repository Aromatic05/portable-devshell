package com.portabledevshell.android.ui.components

import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.hapticfeedback.HapticFeedbackType
import androidx.compose.ui.platform.LocalHapticFeedback
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp

@Composable
fun ExtraKeysBar(
    ctrlActive: Boolean,
    altActive: Boolean,
    onToggleCtrl: () -> Unit,
    onToggleAlt: () -> Unit,
    onSendRaw: (String) -> Unit,
    onPaste: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier
            .fillMaxWidth()
            .background(MaterialTheme.colorScheme.surfaceContainerLow),
    ) {
        HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.4f))
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .horizontalScroll(rememberScrollState())
                .padding(horizontal = 8.dp, vertical = 6.dp),
            horizontalArrangement = Arrangement.spacedBy(6.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            KeyChip("ESC", active = false) { onSendRaw("\u001B") }
            KeyChip("TAB", active = false) { onSendRaw("\t") }
            KeyChip("CTRL", active = ctrlActive, onClick = onToggleCtrl)
            KeyChip("ALT", active = altActive, onClick = onToggleAlt)
            KeyChip("^C", active = false) { onSendRaw("\u0003") }
            KeyChip("^D", active = false) { onSendRaw("\u0004") }
            KeyChip("←", active = false) { onSendRaw("\u001B[D") }
            KeyChip("↓", active = false) { onSendRaw("\u001B[B") }
            KeyChip("↑", active = false) { onSendRaw("\u001B[A") }
            KeyChip("→", active = false) { onSendRaw("\u001B[C") }
            KeyChip("^Z", active = false) { onSendRaw("\u001A") }
            KeyChip("^L", active = false) { onSendRaw("\u000C") }
            KeyChip("/", active = false) { onSendRaw("/") }
            KeyChip("-", active = false) { onSendRaw("-") }
            KeyChip("|", active = false) { onSendRaw("|") }
            KeyChip("~", active = false) { onSendRaw("~") }
            KeyChip("HOME", active = false) { onSendRaw("\u001B[H") }
            KeyChip("END", active = false) { onSendRaw("\u001B[F") }
            KeyChip("PGUP", active = false) { onSendRaw("\u001B[5~") }
            KeyChip("PGDN", active = false) { onSendRaw("\u001B[6~") }
            KeyChip("PASTE", active = false, onClick = onPaste)
        }
    }
}

@Composable
private fun KeyChip(
    label: String,
    active: Boolean,
    onClick: () -> Unit,
) {
    val haptic = LocalHapticFeedback.current
    val bg = if (active) {
        MaterialTheme.colorScheme.primary
    } else {
        MaterialTheme.colorScheme.surfaceContainerHigh
    }
    val fg = if (active) {
        MaterialTheme.colorScheme.onPrimary
    } else {
        MaterialTheme.colorScheme.onSurface
    }
    val borderColor = if (active) {
        MaterialTheme.colorScheme.primary
    } else {
        MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.45f)
    }
    val shape = RoundedCornerShape(9.dp)
    Surface(
        shape = shape,
        color = bg,
        border = BorderStroke(1.dp, borderColor),
        modifier = Modifier
            .height(34.dp)
            .clip(shape)
            .clickable {
                haptic.performHapticFeedback(HapticFeedbackType.TextHandleMove)
                onClick()
            },
    ) {
        Box(
            modifier = Modifier.padding(horizontal = 11.dp),
            contentAlignment = Alignment.Center,
        ) {
            Text(
                text = label,
                color = fg,
                fontSize = 12.sp,
                fontWeight = FontWeight.Bold,
                fontFamily = FontFamily.Monospace,
                letterSpacing = 0.3.sp,
            )
        }
    }
}
