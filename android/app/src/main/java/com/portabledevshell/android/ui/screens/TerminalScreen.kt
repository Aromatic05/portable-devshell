package com.portabledevshell.android.ui.screens

import android.content.ClipboardManager
import android.content.Context
import android.graphics.Typeface
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.View
import android.view.inputmethod.InputMethodManager
import android.widget.Toast
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.horizontalScroll
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.height
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Add
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.CloudDone
import androidx.compose.material.icons.filled.Computer
import androidx.compose.material.icons.filled.Keyboard
import androidx.compose.material.icons.filled.LinkOff
import androidx.compose.material.icons.filled.Memory
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material.icons.filled.TextDecrease
import androidx.compose.material.icons.filled.TextIncrease
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.DisposableEffect
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.viewinterop.AndroidView
import com.portabledevshell.android.terminal.ManagedTerminalTab
import com.portabledevshell.android.terminal.TerminalTabKind
import com.portabledevshell.android.terminal.TerminalTabStatus
import com.portabledevshell.android.ui.AppViewModel
import com.portabledevshell.android.ui.components.ExtraKeysBar
import com.portabledevshell.android.ui.components.StatusPill
import com.portabledevshell.android.ui.theme.StatusAmber
import com.portabledevshell.android.ui.theme.StatusGreen
import com.portabledevshell.android.ui.theme.StatusRose
import com.portabledevshell.android.ui.theme.StatusSky
import com.portabledevshell.android.ui.theme.TerminalColorPalette
import com.termux.terminal.TerminalSession
import com.termux.terminal.TextStyle
import com.termux.view.TerminalView
import com.termux.view.TerminalViewClient

@OptIn(ExperimentalMaterial3Api::class)
@Composable
fun TerminalScreen(
    viewModel: AppViewModel,
    visible: Boolean = true,
) {
    val context = LocalContext.current
    val tabs by viewModel.tabs.collectAsState()
    val activeTabId by viewModel.activeTabId.collectAsState()
    val fontSize by viewModel.terminalFontSize.collectAsState()
    val archState by viewModel.archState.collectAsState()
    val palette by viewModel.terminalPalette.collectAsState()
    val connectionStatus by viewModel.connectionStatus.collectAsState()
    val remoteInstances by viewModel.remoteInstances.collectAsState()
    val savedControlUrl by viewModel.savedControlUrl.collectAsState()

    var ctrlActive by remember { mutableStateOf(false) }
    var altActive by remember { mutableStateOf(false) }
    var showExtraKeys by remember { mutableStateOf(true) }
    var showNewTabSheet by remember { mutableStateOf(false) }
    var pendingCloseTab by remember { mutableStateOf<ManagedTerminalTab?>(null) }
    var terminalViewRef by remember { mutableStateOf<TerminalView?>(null) }

    val activeTab = tabs.find { it.id == activeTabId } ?: tabs.firstOrNull()

    DisposableEffect(terminalViewRef) {
        viewModel.onTerminalInvalidate = {
            terminalViewRef?.post {
                applyTerminalPalette(terminalViewRef, palette)
                terminalViewRef?.onScreenUpdated()
            }
        }
        onDispose { viewModel.onTerminalInvalidate = null }
    }

    LaunchedEffect(palette, activeTab?.id) {
        terminalViewRef?.let { tv ->
            applyTerminalPalette(tv, palette)
            tv.onScreenUpdated()
        }
    }

    LaunchedEffect(visible) {
        if (!visible) {
            terminalViewRef?.let { tv ->
                val imm = context.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
                imm.hideSoftInputFromWindow(tv.windowToken, 0)
                tv.clearFocus()
            }
        }
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .background(palette.backgroundColor)
            .imePadding(),
    ) {
        // Refined terminal chrome top bar
        Column(
            modifier = Modifier
                .fillMaxWidth()
                .background(MaterialTheme.colorScheme.surfaceContainerLow),
        ) {
            Row(
                modifier = Modifier
                    .fillMaxWidth()
                    .padding(horizontal = 10.dp, vertical = 7.dp),
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(4.dp),
            ) {
                Row(
                    modifier = Modifier
                        .weight(1f)
                        .horizontalScroll(rememberScrollState()),
                    horizontalArrangement = Arrangement.spacedBy(7.dp),
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    if (tabs.isEmpty()) {
                        Text(
                            text = "TERMINAL",
                            style = MaterialTheme.typography.labelLarge,
                            fontWeight = FontWeight.Bold,
                            letterSpacing = 0.8.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.padding(start = 4.dp),
                        )
                    } else {
                        for (tab in tabs) {
                            val selected = tab.id == activeTab?.id
                            val dotColor = when {
                                tab.status == TerminalTabStatus.ERROR -> StatusRose
                                tab.status == TerminalTabStatus.EXITED -> MaterialTheme.colorScheme.onSurfaceVariant
                                tab.kind is TerminalTabKind.LocalArch -> StatusGreen
                                tab.kind is TerminalTabKind.LocalAndroidShell -> StatusAmber
                                else -> StatusSky
                            }
                            val bg = if (selected) {
                                MaterialTheme.colorScheme.surfaceContainerHighest
                            } else {
                                MaterialTheme.colorScheme.surfaceContainer
                            }
                            val border = if (selected) {
                                dotColor.copy(alpha = 0.55f)
                            } else {
                                MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f)
                            }
                            val shape = RoundedCornerShape(11.dp)
                            Surface(
                                shape = shape,
                                color = bg,
                                border = BorderStroke(1.dp, border),
                                modifier = Modifier
                                    .clip(shape)
                                    .clickable { viewModel.selectTab(tab.id) },
                            ) {
                                Row(
                                    modifier = Modifier.padding(start = 10.dp, end = 4.dp, top = 4.dp, bottom = 4.dp),
                                    verticalAlignment = Alignment.CenterVertically,
                                    horizontalArrangement = Arrangement.spacedBy(5.dp),
                                ) {
                                    Surface(
                                        modifier = Modifier.size(7.dp),
                                        shape = CircleShape,
                                        color = dotColor,
                                    ) {}
                                    Text(
                                        text = tab.title,
                                        color = if (selected) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                                        fontSize = 12.sp,
                                        fontWeight = if (selected) FontWeight.Bold else FontWeight.Medium,
                                        fontFamily = FontFamily.Monospace,
                                    )
                                    Box(
                                        modifier = Modifier
                                            .clip(CircleShape)
                                            .clickable {
                                                if (tab.status == TerminalTabStatus.RUNNING) {
                                                    pendingCloseTab = tab
                                                } else {
                                                    viewModel.closeTab(tab.id)
                                                }
                                            }
                                            .padding(5.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Icon(
                                            imageVector = Icons.Default.Close,
                                            contentDescription = "Close tab",
                                            tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                            modifier = Modifier.size(14.dp),
                                        )
                                    }
                                }
                            }
                        }
                    }
                }

                if (tabs.isEmpty()) {
                    if (connectionStatus.isOnline) {
                        StatusPill(
                            label = connectionStatus.linkLabel,
                            color = StatusGreen,
                        )
                    }
                } else {
                    IconButton(onClick = { viewModel.cycleTerminalPalette() }, modifier = Modifier.size(32.dp)) {
                        Icon(
                            Icons.Default.Palette,
                            contentDescription = "Switch terminal palette",
                            tint = MaterialTheme.colorScheme.primary,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    IconButton(onClick = { showExtraKeys = !showExtraKeys }, modifier = Modifier.size(32.dp)) {
                        Icon(
                            Icons.Default.Keyboard,
                            contentDescription = "Toggle extra keys",
                            tint = if (showExtraKeys) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant,
                            modifier = Modifier.size(18.dp),
                        )
                    }
                    IconButton(onClick = { viewModel.setFontSize(fontSize - 2) }, modifier = Modifier.size(32.dp)) {
                        Icon(Icons.Default.TextDecrease, contentDescription = "Decrease font", modifier = Modifier.size(17.dp))
                    }
                    IconButton(onClick = { viewModel.setFontSize(fontSize + 2) }, modifier = Modifier.size(32.dp)) {
                        Icon(Icons.Default.TextIncrease, contentDescription = "Increase font", modifier = Modifier.size(17.dp))
                    }
                }
                IconButton(
                    onClick = { showNewTabSheet = true },
                    modifier = Modifier.size(32.dp),
                ) {
                    Icon(Icons.Default.Add, contentDescription = "New terminal", modifier = Modifier.size(20.dp))
                }
            }
            HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f))
        }

        // Terminal canvas or quick launcher
        Box(
            modifier = Modifier
                .weight(1f)
                .fillMaxWidth()
                .background(palette.backgroundColor),
            contentAlignment = Alignment.Center,
        ) {
            if (activeTab == null) {
                val readyInstances = remoteInstances.filter { it.ready }
                Surface(
                    shape = RoundedCornerShape(22.dp),
                    color = MaterialTheme.colorScheme.surfaceContainer,
                    border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f)),
                    modifier = Modifier
                        .fillMaxWidth()
                        .padding(horizontal = 20.dp, vertical = 16.dp),
                ) {
                    Column(
                        horizontalAlignment = Alignment.CenterHorizontally,
                        verticalArrangement = Arrangement.spacedBy(12.dp),
                        modifier = Modifier
                            .verticalScroll(rememberScrollState())
                            .padding(22.dp),
                    ) {
                        Surface(
                            shape = RoundedCornerShape(16.dp),
                            color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.65f),
                            modifier = Modifier.size(56.dp),
                        ) {
                            Icon(
                                Icons.Default.Terminal,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.primary,
                                modifier = Modifier.padding(14.dp),
                            )
                        }
                        Text(
                            text = "Portable DevShell",
                            style = MaterialTheme.typography.titleLarge,
                        )
                        Text(
                            text = "Native Nerd Font terminal for your bound Control instances and local Arch container.",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            textAlign = TextAlign.Center,
                        )

                        // Quick 1-tap launch buttons for ready remote instances right on empty screen!
                        if (readyInstances.isNotEmpty()) {
                            Column(
                                verticalArrangement = Arrangement.spacedBy(8.dp),
                                modifier = Modifier.fillMaxWidth(),
                            ) {
                                for (inst in readyInstances) {
                                    Button(
                                        onClick = { viewModel.openRemoteInstanceTerminal(inst) },
                                        shape = RoundedCornerShape(14.dp),
                                        modifier = Modifier.fillMaxWidth(),
                                    ) {
                                        Icon(Icons.Default.Terminal, contentDescription = null, modifier = Modifier.size(18.dp))
                                        Spacer(Modifier.width(8.dp))
                                        Text("Open ${inst.name}")
                                    }
                                }
                            }
                        }

                        Row(
                            horizontalArrangement = Arrangement.spacedBy(10.dp),
                            modifier = Modifier.fillMaxWidth(),
                        ) {
                            if (archState.containerStatus.running) {
                                FilledTonalButton(
                                    onClick = { viewModel.openLocalArchTerminal() },
                                    shape = RoundedCornerShape(14.dp),
                                    modifier = Modifier.weight(1f),
                                ) {
                                    Icon(Icons.Default.Memory, contentDescription = null, modifier = Modifier.size(17.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("Arch Shell")
                                }
                            } else {
                                FilledTonalButton(
                                    onClick = { viewModel.selectDestination(2) },
                                    shape = RoundedCornerShape(14.dp),
                                    modifier = Modifier.weight(1f),
                                ) {
                                    Icon(Icons.Default.Memory, contentDescription = null, modifier = Modifier.size(17.dp))
                                    Spacer(Modifier.width(6.dp))
                                    Text("Local Arch")
                                }
                            }
                            OutlinedButton(
                                onClick = { viewModel.openLocalAndroidShell() },
                                shape = RoundedCornerShape(14.dp),
                                modifier = Modifier.weight(1f),
                            ) {
                                Text("Android Shell")
                            }
                        }

                        if (savedControlUrl.isBlank()) {
                            TextButton(onClick = { viewModel.selectDestination(1) }) {
                                Icon(Icons.Default.Cloud, contentDescription = null, modifier = Modifier.size(16.dp))
                                Spacer(Modifier.width(6.dp))
                                Text("Bind Control Server")
                            }
                        }
                    }
                }
            } else {
                AndroidView(
                    modifier = Modifier
                        .fillMaxSize()
                        .padding(horizontal = 4.dp),
                    factory = { ctx ->
                        val nerdFont = runCatching {
                            Typeface.createFromAsset(ctx.assets, "fonts/JetBrainsMonoNF.ttf")
                        }.getOrDefault(Typeface.MONOSPACE)
                        TerminalView(ctx, null).apply {
                            visibility = if (visible) View.VISIBLE else View.INVISIBLE
                            setBackgroundColor(palette.backgroundArgb)
                            setTextSize(fontSize)
                            setTypeface(nerdFont)
                            keepScreenOn = true
                            isFocusable = true
                            isFocusableInTouchMode = true
                            setTerminalViewClient(
                                object : TerminalViewClient {
                                    override fun onScale(scale: Float): Float {
                                        val current = viewModel.terminalFontSize.value
                                        val next = (current * scale).toInt().coerceIn(18, 64)
                                        viewModel.setFontSize(next)
                                        return 1.0f
                                    }

                                    override fun onSingleTapUp(e: MotionEvent?) {
                                        requestFocus()
                                        val imm = ctx.getSystemService(Context.INPUT_METHOD_SERVICE) as InputMethodManager
                                        imm.showSoftInput(this@apply, InputMethodManager.SHOW_IMPLICIT)
                                    }

                                    override fun shouldBackButtonBeMappedToEscape(): Boolean = false
                                    override fun shouldEnforceCharBasedInput(): Boolean = true
                                    override fun shouldUseCtrlSpaceWorkaround(): Boolean = false
                                    override fun isTerminalViewSelected(): Boolean = true
                                    override fun copyModeChanged(copyMode: Boolean) = Unit
                                    override fun onKeyDown(keyCode: Int, e: KeyEvent?, session: TerminalSession?): Boolean = false
                                    override fun onKeyUp(keyCode: Int, e: KeyEvent?): Boolean = false
                                    override fun onLongPress(event: MotionEvent?): Boolean = false
                                    override fun readControlKey(): Boolean {
                                        val current = ctrlActive
                                        if (current) ctrlActive = false
                                        return current
                                    }

                                    override fun readAltKey(): Boolean {
                                        val current = altActive
                                        if (current) altActive = false
                                        return current
                                    }

                                    override fun readShiftKey(): Boolean = false
                                    override fun readFnKey(): Boolean = false
                                    override fun onCodePoint(codePoint: Int, ctrlDown: Boolean, session: TerminalSession?): Boolean = false
                                    override fun onEmulatorSet() {
                                        applyTerminalPalette(this@apply, palette)
                                        val emu = mEmulator ?: return
                                        viewModel.updateMeasuredTerminalSize(emu.mColumns, emu.mRows)
                                        activeTab.onResizeRemote?.invoke(emu.mColumns, emu.mRows)
                                    }

                                    override fun logError(tag: String?, message: String?) = Unit
                                    override fun logWarn(tag: String?, message: String?) = Unit
                                    override fun logInfo(tag: String?, message: String?) = Unit
                                    override fun logDebug(tag: String?, message: String?) = Unit
                                    override fun logVerbose(tag: String?, message: String?) = Unit
                                    override fun logStackTraceWithMessage(tag: String?, message: String?, e: Exception?) = Unit
                                    override fun logStackTrace(tag: String?, e: Exception?) = Unit
                                },
                            )
                            attachSession(activeTab.session)
                            applyTerminalPalette(this, palette)
                            terminalViewRef = this
                        }
                    },
                    update = { view ->
                        view.visibility = if (visible) View.VISIBLE else View.INVISIBLE
                        view.setBackgroundColor(palette.backgroundArgb)
                        view.setTextSize(fontSize)
                        if (view.currentSession !== activeTab.session) {
                            view.attachSession(activeTab.session)
                        }
                        applyTerminalPalette(view, palette)
                        view.mEmulator?.let { emu ->
                            viewModel.updateMeasuredTerminalSize(emu.mColumns, emu.mRows)
                            activeTab.onResizeRemote?.invoke(emu.mColumns, emu.mRows)
                        }
                    },
                )
            }
        }

        // One-tap Reconnect banner when a remote terminal tab exits or loses connection
        AnimatedVisibility(
            visible = activeTab != null &&
                activeTab.kind is TerminalTabKind.RemoteInstance &&
                activeTab.status != TerminalTabStatus.RUNNING,
        ) {
            if (activeTab != null) {
                Surface(
                    color = MaterialTheme.colorScheme.surfaceContainerHigh,
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(horizontal = 14.dp, vertical = 8.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = activeTab.statusNote ?: "Session disconnected",
                            style = MaterialTheme.typography.bodySmall,
                            color = if (activeTab.status == TerminalTabStatus.ERROR) {
                                MaterialTheme.colorScheme.error
                            } else {
                                MaterialTheme.colorScheme.onSurfaceVariant
                            },
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        Spacer(Modifier.width(10.dp))
                        FilledTonalButton(
                            onClick = { viewModel.reconnectTab(activeTab.id) },
                            shape = RoundedCornerShape(10.dp),
                        ) {
                            Icon(Icons.Default.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Reconnect", fontSize = 12.sp)
                        }
                    }
                }
            }
        }

        AnimatedVisibility(visible = activeTab != null && showExtraKeys) {
            if (activeTab != null) {
                ExtraKeysBar(
                    ctrlActive = ctrlActive,
                    altActive = altActive,
                    onToggleCtrl = { ctrlActive = !ctrlActive },
                    onToggleAlt = { altActive = !altActive },
                    onSendRaw = { seq -> activeTab.session.write(seq) },
                    onPaste = {
                        val clip = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                        val text = clip.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()
                        if (!text.isNullOrEmpty()) {
                            activeTab.session.write(text)
                        } else {
                            Toast.makeText(context, "Clipboard is empty", Toast.LENGTH_SHORT).show()
                        }
                    },
                )
            }
        }
    }

    // Unified "New Terminal" BottomSheet: 1-tap launch for bound Control instances + Local Arch + Android Shell
    pendingCloseTab?.let { tabToClose ->
        AlertDialog(
            onDismissRequest = { pendingCloseTab = null },
            title = { Text("Close terminal tab?") },
            text = {
                Text("Closing \"${tabToClose.title}\" will end the active session in this tab.")
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingCloseTab = null
                        viewModel.closeTab(tabToClose.id)
                    },
                ) {
                    Text("Close", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingCloseTab = null }) {
                    Text("Cancel")
                }
            },
        )
    }

    if (showNewTabSheet) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { showNewTabSheet = false },
            sheetState = sheetState,
            containerColor = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 20.dp)
                    .padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(10.dp),
            ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.SpaceBetween,
                    verticalAlignment = Alignment.CenterVertically,
                ) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                    ) {
                        Text("New Terminal", style = MaterialTheme.typography.titleLarge)
                        if (connectionStatus.isOnline) {
                            StatusPill(
                                label = connectionStatus.linkLabel,
                                color = StatusGreen,
                            )
                        }
                    }
                    if (connectionStatus.isOnline) {
                        IconButton(onClick = { viewModel.refreshControlInstances() }) {
                            Icon(Icons.Default.Refresh, contentDescription = "Refresh instances")
                        }
                    }
                }

                if (remoteInstances.isNotEmpty()) {
                    Text(
                        text = "CONTROL INSTANCES",
                        style = MaterialTheme.typography.labelSmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                    for (inst in remoteInstances) {
                        TerminalTargetRow(
                            icon = if (inst.connectionState == "connected") Icons.Default.CloudDone else Icons.Default.Computer,
                            title = inst.name,
                            subtitle = inst.homeDirectory.ifBlank { "/" },
                            badge = inst.state,
                            badgeColor = if (inst.ready) StatusGreen else MaterialTheme.colorScheme.onSurfaceVariant,
                            enabled = inst.ready,
                            onClick = {
                                showNewTabSheet = false
                                viewModel.openRemoteInstanceTerminal(inst)
                            },
                        )
                    }
                }

                Text(
                    text = "LOCAL",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    modifier = Modifier.padding(top = 4.dp),
                )
                TerminalTargetRow(
                    icon = Icons.Default.Memory,
                    title = "Arch Linux Container",
                    subtitle = if (archState.containerStatus.running) {
                        if (archState.hasRoot == true) "Rootful container running" else "PRoot container running"
                    } else {
                        "Start in Arch tab first"
                    },
                    badge = if (archState.containerStatus.running) "Running" else "Stopped",
                    badgeColor = if (archState.containerStatus.running) StatusGreen else MaterialTheme.colorScheme.onSurfaceVariant,
                    enabled = archState.containerStatus.running,
                    onClick = {
                        showNewTabSheet = false
                        viewModel.openLocalArchTerminal()
                    },
                )
                TerminalTargetRow(
                    icon = Icons.Default.PhoneAndroid,
                    title = "Android Shell",
                    subtitle = "Local /system/bin/sh with bundled worker CLI",
                    badge = "Ready",
                    badgeColor = StatusAmber,
                    enabled = true,
                    onClick = {
                        showNewTabSheet = false
                        viewModel.openLocalAndroidShell()
                    },
                )

                if (savedControlUrl.isNotBlank()) {
                    HorizontalDivider(
                        color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.3f),
                        modifier = Modifier.padding(top = 4.dp),
                    )
                    Row(
                        modifier = Modifier.fillMaxWidth(),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = savedControlUrl,
                            fontFamily = FontFamily.Monospace,
                            fontSize = 11.sp,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                            maxLines = 1,
                            overflow = TextOverflow.Ellipsis,
                            modifier = Modifier.weight(1f),
                        )
                        TextButton(
                            onClick = {
                                showNewTabSheet = false
                                viewModel.unbindControl()
                            },
                        ) {
                            Icon(
                                Icons.Default.LinkOff,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.error,
                                modifier = Modifier.size(16.dp),
                            )
                            Spacer(Modifier.width(4.dp))
                            Text("Unbind", color = MaterialTheme.colorScheme.error, fontSize = 12.sp)
                        }
                    }
                }
            }
        }
    }
}

@Composable
private fun TerminalTargetRow(
    icon: ImageVector,
    title: String,
    subtitle: String,
    badge: String,
    badgeColor: Color,
    enabled: Boolean,
    onClick: () -> Unit,
) {
    val shape = RoundedCornerShape(14.dp)
    Surface(
        modifier = Modifier
            .fillMaxWidth()
            .clip(shape)
            .clickable(enabled = enabled, onClick = onClick),
        shape = shape,
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.3f)),
    ) {
        Row(
            modifier = Modifier
                .fillMaxWidth()
                .padding(horizontal = 14.dp, vertical = 12.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Icon(
                imageVector = icon,
                contentDescription = null,
                tint = if (enabled) MaterialTheme.colorScheme.primary else MaterialTheme.colorScheme.onSurfaceVariant.copy(alpha = 0.5f),
                modifier = Modifier.size(22.dp),
            )
            Column(modifier = Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(
                    text = title,
                    style = MaterialTheme.typography.bodyMedium,
                    fontWeight = FontWeight.SemiBold,
                    color = if (enabled) MaterialTheme.colorScheme.onSurface else MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
                Text(
                    text = subtitle,
                    style = MaterialTheme.typography.bodySmall,
                    fontFamily = FontFamily.Monospace,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
            StatusPill(label = badge, color = badgeColor)
        }
    }
}

private fun applyTerminalPalette(view: TerminalView?, palette: TerminalColorPalette) {
    val tv = view ?: return
    tv.setBackgroundColor(palette.backgroundArgb)
    val emu = tv.mEmulator ?: return
    val colors = emu.mColors.mCurrentColors
    for (i in 0 until minOf(16, palette.ansi16.size)) {
        colors[i] = palette.ansi16[i]
    }
    colors[TextStyle.COLOR_INDEX_FOREGROUND] = palette.foregroundArgb
    colors[TextStyle.COLOR_INDEX_BACKGROUND] = palette.backgroundArgb
    colors[TextStyle.COLOR_INDEX_CURSOR] = palette.cursorArgb
}
