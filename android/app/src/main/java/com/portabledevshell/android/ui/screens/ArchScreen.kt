package com.portabledevshell.android.ui.screens

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.widget.Toast
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.navigationBarsPadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Bolt
import androidx.compose.material.icons.filled.Close
import androidx.compose.material.icons.filled.ContentCopy
import androidx.compose.material.icons.filled.ContentPaste
import androidx.compose.material.icons.filled.DeleteOutline
import androidx.compose.material.icons.filled.Download
import androidx.compose.material.icons.filled.FolderOpen
import androidx.compose.material.icons.filled.Hub
import androidx.compose.material.icons.filled.Palette
import androidx.compose.material.icons.filled.PhoneAndroid
import androidx.compose.material.icons.filled.PlayArrow
import androidx.compose.material.icons.filled.Refresh
import androidx.compose.material.icons.filled.Stop
import androidx.compose.material.icons.filled.SystemUpdate
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material.icons.filled.Tune
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.Button
import androidx.compose.material3.Checkbox
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.FilledTonalButton
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.LinearProgressIndicator
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.ModalBottomSheet
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.material3.rememberModalBottomSheetState
import androidx.compose.runtime.Composable
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import com.portabledevshell.android.container.ArchRootfsSources
import com.portabledevshell.android.ui.AppViewModel
import com.portabledevshell.android.ui.components.HeroStatusCard
import com.portabledevshell.android.ui.components.MetricTile
import com.portabledevshell.android.ui.components.SectionCard
import com.portabledevshell.android.ui.components.SelectableOptionRow
import com.portabledevshell.android.ui.components.StatusPill
import com.portabledevshell.android.ui.theme.StatusAmber
import com.portabledevshell.android.ui.theme.StatusGreen
import com.portabledevshell.android.ui.theme.StatusRose

@OptIn(ExperimentalLayoutApi::class, ExperimentalMaterial3Api::class)
@Composable
fun ArchScreen(viewModel: AppViewModel) {
    val context = LocalContext.current
    val state by viewModel.archState.collectAsState()
    val dnsServers by viewModel.currentDns.collectAsState()
    val themeStyle by viewModel.themeStyle.collectAsState()
    val savedControlUrl by viewModel.savedControlUrl.collectAsState()
    val connectionStatus by viewModel.connectionStatus.collectAsState()
    val remoteInstances by viewModel.remoteInstances.collectAsState()
    val appUpdateState by viewModel.appUpdateState.collectAsState()
    val presets = remember { ArchRootfsSources.presetsForDevice() }

    var selectedPresetIdx by remember { mutableIntStateOf(0) }
    val activePreset = presets[selectedPresetIdx.coerceIn(0, presets.lastIndex)]

    var showCustomRootfsSheet by remember { mutableStateOf(false) }
    var customUrl by remember { mutableStateOf(activePreset.url) }
    var customMirror by remember { mutableStateOf(activePreset.mirror) }
    var customSha256 by remember { mutableStateOf("") }
    var allowInsecureCustomHttp by remember { mutableStateOf(false) }

    var showEnrollSheet by remember { mutableStateOf(false) }
    var enrollController by remember(savedControlUrl) { mutableStateOf(savedControlUrl) }
    var enrollCode by remember { mutableStateOf("") }

    var showResetConfirm by remember { mutableStateOf(false) }
    var pendingOverwriteAction by remember { mutableStateOf<(() -> Unit)?>(null) }
    var pendingOverwriteLabel by remember { mutableStateOf("") }
    var pendingStopAction by remember { mutableStateOf<(() -> Unit)?>(null) }
    var pendingStopTitle by remember { mutableStateOf("") }
    var pendingStopMessage by remember { mutableStateOf("") }
    var selectedPackages by remember { mutableStateOf(setOf("git", "openssh", "ripgrep", "vim", "tmux")) }

    val pickTarball = rememberLauncherForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            if (state.rootfsInstalled) {
                pendingOverwriteLabel = "Import selected local tarball and replace the existing Arch rootfs?"
                pendingOverwriteAction = { viewModel.importLocalRootfs(uri, activePreset.mirror) }
            } else {
                viewModel.importLocalRootfs(uri, activePreset.mirror)
            }
        }
    }

    val readClipboard: () -> String = {
        val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.primaryClip?.getItemAt(0)?.coerceToText(context)?.toString()?.trim().orEmpty()
    }

    val isRunning = state.containerStatus.running
    val rootReady = state.hasRoot == true
    val runtimeReady = state.hasRoot != null
    val isProotMode = state.hasRoot == false
    val controlOnline = connectionStatus.isOnline
    val selectedWorker = state.selectedWorker
    val selectionRequired = state.workerCandidates.isNotEmpty() && selectedWorker == null
    val archWorkerOnline = state.matchesControl(savedControlUrl) &&
        remoteInstances.any { it.name == state.workerInstance && it.ready }
    val nativeWorkerOnline = remoteInstances.any { it.name == state.nativeWorkerInstance && it.ready }

    val beaconColor = when {
        isRunning || nativeWorkerOnline -> StatusGreen
        rootReady -> MaterialTheme.colorScheme.primary
        state.hasRoot == null -> StatusAmber
        else -> MaterialTheme.colorScheme.primary
    }
    val beaconLabel = when {
        isRunning && archWorkerOnline -> "Container & Worker Online"
        isRunning -> if (isProotMode) "PRoot Arch Running" else "Container Running"
        rootReady -> "Root Ready"
        state.hasRoot == null -> "Checking Runtime"
        nativeWorkerOnline -> "Android Worker Online"
        else -> "PRoot Ready (No Root)"
    }

    Column(
        modifier = Modifier
            .fillMaxSize()
            .verticalScroll(rememberScrollState())
            .padding(horizontal = 16.dp, vertical = 14.dp),
        verticalArrangement = Arrangement.spacedBy(14.dp),
    ) {
        // Clean header
        Row(
            modifier = Modifier.fillMaxWidth(),
            horizontalArrangement = Arrangement.SpaceBetween,
            verticalAlignment = Alignment.CenterVertically,
        ) {
            Column {
                Text(
                    text = "LOCAL RUNTIME",
                    style = MaterialTheme.typography.labelSmall,
                    color = MaterialTheme.colorScheme.primary,
                )
                Text(
                    text = if (rootReady) "Arch Container" else "Local Worker",
                    style = MaterialTheme.typography.headlineSmall,
                )
            }
            Row(verticalAlignment = Alignment.CenterVertically) {
                IconButton(onClick = { viewModel.cycleThemeStyle() }) {
                    Icon(
                        Icons.Default.Palette,
                        contentDescription = "Theme: ${themeStyle.label}",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
                IconButton(onClick = { viewModel.refreshArchEnvironment() }) {
                    Icon(
                        Icons.Default.Refresh,
                        contentDescription = "Refresh",
                        tint = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }
            }
        }

        // Full Arch Linux Container (Rootful mount namespace OR Rootless PRoot) + 1-tap auto reverse Worker
        HeroStatusCard(
            beaconLabel = beaconLabel,
            beaconColor = beaconColor,
            pillLabel = if (isRunning) "Running" else "Stopped",
            pillColor = if (isRunning) StatusGreen else MaterialTheme.colorScheme.onSurfaceVariant,
            wordmark = if (isProotMode) "Arch Linux (PRoot)" else "Arch Linux",
            subtitle = when {
                isProotMode && controlOnline ->
                    "Rootless PRoot container (zero root) · pacman · auto reverse-connect"
                isProotMode ->
                    "Rootless PRoot container (zero root) · offline mode · live DNS sync"
                controlOnline ->
                    "Rootful mount namespace (not a security sandbox) · aid_inet (3003) · auto reverse-connect"
                else ->
                    "Rootful mount namespace (not a security sandbox) · offline mode · live DNS sync"
            },
            busy = state.busyMessage != null,
        ) {
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    MetricTile(
                        label = "Arch ABI",
                        value = ArchRootfsSources.deviceArch(),
                        modifier = Modifier.weight(1f),
                    )
                    MetricTile(
                        label = "Rootfs",
                        value = if (state.rootfsInstalled) "Installed" else "Not installed",
                        valueColor = if (state.rootfsInstalled) StatusGreen else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                    )
                }
                Row(
                    modifier = Modifier.fillMaxWidth(),
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                ) {
                    MetricTile(
                        label = "Worker",
                        value = when {
                            archWorkerOnline -> "Online"
                            state.workerRunning -> "PID ${state.workerPid ?: "ok"}"
                            state.workerEnrolled -> "Enrolled"
                            else -> "Idle"
                        },
                        valueColor = if (archWorkerOnline || state.workerRunning) StatusGreen else MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier.weight(1f),
                    )
                    MetricTile(
                        label = "DNS",
                        value = dnsServers.joinToString(", ").ifEmpty { "auto" },
                        modifier = Modifier.weight(1f),
                    )
                }

                if (state.busyMessage != null) {
                    Column(verticalArrangement = Arrangement.spacedBy(6.dp)) {
                        LinearProgressIndicator(
                            modifier = Modifier.fillMaxWidth(),
                            trackColor = MaterialTheme.colorScheme.surfaceContainerHighest,
                        )
                        Text(
                            text = state.busyMessage!!,
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.primary,
                        )
                    }
                }

                // Primary 1-tap seamless deploy & auto reverse connect when Control is online!
                if (runtimeReady && controlOnline && !selectionRequired && (!isRunning || !archWorkerOnline)) {
                    Button(
                        onClick = {
                            viewModel.deployAndConnectArchWorker(
                                rootfsUrl = activePreset.url,
                                mirror = activePreset.mirror,
                                sha256SumsUrl = activePreset.sha256SumsUrl,
                            )
                        },
                        enabled = state.busyMessage == null,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Default.Bolt, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            when {
                                !state.rootfsInstalled -> "Install Arch & Auto-Connect Worker"
                                !isRunning -> "Start Container & Auto-Connect"
                                else -> "Auto-Connect Worker to Control"
                            },
                        )
                    }
                } else if (runtimeReady && !controlOnline) {
                    Text(
                        text = "Control is offline. Pair on the Control tab for 1-tap Deploy & Connect, or start offline / use Manual Enroll below.",
                        style = MaterialTheme.typography.bodySmall,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                }

                // Standalone / direct container lifecycle controls (always available offline!)
                Row(
                    horizontalArrangement = Arrangement.spacedBy(10.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    if (isRunning) {
                        FilledTonalButton(
                            onClick = { viewModel.openLocalArchTerminal() },
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Icon(Icons.Default.Terminal, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Enter Shell")
                        }
                        OutlinedButton(
                            onClick = {
                                pendingStopTitle = "Stop Arch Container?"
                                pendingStopMessage = "Stopping the container will terminate running processes and disconnect any active Arch shells or workers."
                                pendingStopAction = { viewModel.stopContainer() }
                            },
                            enabled = state.busyMessage == null,
                            shape = RoundedCornerShape(14.dp),
                        ) {
                            Icon(
                                Icons.Default.Stop,
                                contentDescription = null,
                                tint = MaterialTheme.colorScheme.error,
                                modifier = Modifier.size(18.dp),
                            )
                            Spacer(Modifier.width(4.dp))
                            Text("Stop", color = MaterialTheme.colorScheme.error)
                        }
                    } else {
                        FilledTonalButton(
                            onClick = { viewModel.startContainer(activePreset.mirror) },
                            enabled = runtimeReady && state.rootfsInstalled && state.busyMessage == null,
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Icon(Icons.Default.PlayArrow, contentDescription = null, modifier = Modifier.size(18.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Start Offline")
                        }
                    }
                }
            }

            // Tap-only Minimal Arch Rootfs setup (ZERO text inputs on main screen!)
            if (!state.rootfsInstalled || !isRunning) {
                SectionCard(
                    title = if (state.rootfsInstalled) "Rootfs Source" else "Setup Arch Rootfs",
                    icon = Icons.Default.Download,
                    trailing = {
                        Row(verticalAlignment = Alignment.CenterVertically) {
                            TextButton(
                                onClick = {
                                    customUrl = activePreset.url
                                    customMirror = activePreset.mirror
                                    customSha256 = ""
                                    allowInsecureCustomHttp = false
                                    showCustomRootfsSheet = true
                                },
                            ) {
                                Text("Custom", fontSize = 12.sp)
                            }
                            if (state.rootfsInstalled) {
                                IconButton(
                                    onClick = { showResetConfirm = true },
                                    enabled = state.busyMessage == null,
                                ) {
                                    Icon(
                                        Icons.Default.DeleteOutline,
                                        contentDescription = "Reset rootfs",
                                        tint = MaterialTheme.colorScheme.error,
                                        modifier = Modifier.size(18.dp),
                                    )
                                }
                            }
                        }
                    },
                ) {
                    Column(verticalArrangement = Arrangement.spacedBy(8.dp)) {
                        presets.forEachIndexed { idx, preset ->
                            SelectableOptionRow(
                                title = preset.title,
                                subtitle = preset.description,
                                selected = idx == selectedPresetIdx,
                                onClick = { selectedPresetIdx = idx },
                            )
                        }
                    }
                    Row(
                        horizontalArrangement = Arrangement.spacedBy(10.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Button(
                            onClick = {
                                val run = {
                                    viewModel.downloadRootfs(
                                        url = activePreset.url,
                                        mirror = activePreset.mirror,
                                        sha256SumsUrl = activePreset.sha256SumsUrl,
                                    )
                                }
                                if (state.rootfsInstalled) {
                                    pendingOverwriteLabel = "Download ${activePreset.title} and replace the existing Arch rootfs?"
                                    pendingOverwriteAction = run
                                } else {
                                    run()
                                }
                            },
                            enabled = runtimeReady && state.busyMessage == null,
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Icon(Icons.Default.Download, contentDescription = null, modifier = Modifier.size(17.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Download")
                        }
                        OutlinedButton(
                            onClick = { pickTarball.launch(arrayOf("*/*")) },
                            enabled = runtimeReady && state.busyMessage == null,
                            shape = RoundedCornerShape(14.dp),
                            modifier = Modifier.weight(1f),
                        ) {
                            Icon(Icons.Default.FolderOpen, contentDescription = null, modifier = Modifier.size(17.dp))
                            Spacer(Modifier.width(6.dp))
                            Text("Import File")
                        }
                    }
                }
            }

            // Running container tools: tap-only packages + live Worker controls
            if (isRunning) {
                SectionCard(
                    title = "Packages",
                    icon = Icons.Default.Tune,
                ) {
                    FlowRow(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        verticalArrangement = Arrangement.spacedBy(6.dp),
                    ) {
                        for (pkg in ArchRootfsSources.recommendedPackages) {
                            val checked = pkg in selectedPackages
                            FilterChip(
                                selected = checked,
                                onClick = {
                                    selectedPackages = if (checked) selectedPackages - pkg else selectedPackages + pkg
                                },
                                label = { Text(pkg, fontFamily = FontFamily.Monospace, fontSize = 12.sp) },
                                shape = RoundedCornerShape(10.dp),
                            )
                        }
                    }
                    FilledTonalButton(
                        onClick = { viewModel.installRecommendedPackages(selectedPackages.toList()) },
                        enabled = state.busyMessage == null && selectedPackages.isNotEmpty(),
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Text("Install ${selectedPackages.size} Packages via pacman")
                    }
                }

                SectionCard(
                    title = "Local DevShell Worker",
                    icon = Icons.Default.Hub,
                    trailing = {
                        Row(
                            verticalAlignment = Alignment.CenterVertically,
                            horizontalArrangement = Arrangement.spacedBy(6.dp),
                        ) {
                            StatusPill(
                                label = when {
                                    archWorkerOnline -> "Online"
                                    state.workerRunning -> "Running"
                                    state.workerEnrolled -> "Enrolled"
                                    else -> "Stopped"
                                },
                                color = if (archWorkerOnline || state.workerRunning) StatusGreen else MaterialTheme.colorScheme.onSurfaceVariant,
                            )
                            if (!controlOnline && (!rootReady || state.workerCandidates.isEmpty())) {
                                TextButton(
                                    onClick = {
                                        enrollController = savedControlUrl
                                        enrollCode = ""
                                        showEnrollSheet = true
                                    },
                                ) {
                                    Text("Manual", fontSize = 12.sp)
                                }
                            }
                        }
                    },
                ) {
                    if (selectionRequired) Text("Select an existing Arch Worker")
                    state.workerCandidates.forEach { worker ->
                        if (worker == selectedWorker) {
                            Text(worker.instance + (state.workerVersion?.let { " · v$it" } ?: ""))
                            Text(worker.origin, style = MaterialTheme.typography.bodySmall)
                        } else {
                            TextButton(
                                onClick = { viewModel.selectArchWorker(worker.instance) },
                                enabled = state.busyMessage == null,
                            ) { Text("Select ${worker.instance} · ${worker.origin}") }
                        }
                    }
                    if (!selectionRequired) Row(
                        horizontalArrangement = Arrangement.spacedBy(8.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        if (state.workerRunning) {
                            OutlinedButton(
                                onClick = {
                                    pendingStopTitle = "Stop Arch Worker?"
                                    pendingStopMessage = "Stopping the Arch worker will disconnect \"${state.workerInstance}\" from Control."
                                    pendingStopAction = { viewModel.stopLocalWorker(state.workerInstance) }
                                },
                                enabled = state.busyMessage == null,
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.weight(1f),
                            ) { Text("Stop", color = MaterialTheme.colorScheme.error) }
                        } else {
                            Button(
                                onClick = {
                                    if (controlOnline && !state.workerEnrolled) {
                                        viewModel.deployAndConnectArchWorker(activePreset.url, activePreset.mirror)
                                    } else {
                                        viewModel.startLocalWorker(state.workerInstance)
                                    }
                                },
                                enabled = state.busyMessage == null,
                                shape = RoundedCornerShape(12.dp),
                                modifier = Modifier.weight(1f),
                            ) { Text(if (controlOnline && !state.workerEnrolled) "Connect" else "Start") }
                        }
                        OutlinedButton(
                            onClick = { viewModel.readLocalWorkerLogs(state.workerInstance) },
                            shape = RoundedCornerShape(12.dp),
                            modifier = Modifier.weight(1f),
                        ) { Text("Logs") }
                    }
                }
            }

        if (isProotMode) {
            // Lightweight non-root Android Shell & Bionic Worker remains available alongside PRoot Arch.
            SectionCard(
                title = "Lightweight Android Worker",
                icon = Icons.Default.PhoneAndroid,
                trailing = {
                    StatusPill(
                        label = when {
                            nativeWorkerOnline -> "Online"
                            state.nativeWorkerRunning -> "Running"
                            else -> "Idle"
                        },
                        color = if (nativeWorkerOnline || state.nativeWorkerRunning) StatusGreen else MaterialTheme.colorScheme.onSurfaceVariant,
                    )
                },
            ) {
                Text(
                    text = "Zero-overhead /system/bin/sh + bundled Bionic worker (${state.nativeWorkerInstance}) when you don't need full Arch.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                if (controlOnline && !nativeWorkerOnline) {
                    Button(
                        onClick = { viewModel.deployAndConnectNativeAndroidWorker() },
                        enabled = state.busyMessage == null,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Default.Bolt, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Connect Android Worker to Control", maxLines = 1)
                    }
                } else if (nativeWorkerOnline) {
                    Button(
                        onClick = { viewModel.openRemoteTerminal(state.nativeWorkerInstance) },
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Icon(Icons.Default.Terminal, contentDescription = null, modifier = Modifier.size(18.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Open ${state.nativeWorkerInstance} Terminal", maxLines = 1)
                    }
                }
                Row(
                    horizontalArrangement = Arrangement.spacedBy(8.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    FilledTonalButton(
                        onClick = { viewModel.openLocalAndroidShell() },
                        shape = RoundedCornerShape(14.dp),
                        contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(Icons.Default.Terminal, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text("Shell", maxLines = 1, softWrap = false)
                    }
                    if (state.nativeWorkerRunning) {
                        OutlinedButton(
                            onClick = {
                                pendingStopTitle = "Stop Native Android Worker?"
                                pendingStopMessage = "Stopping the native worker will disconnect \"${state.nativeWorkerInstance}\" from Control."
                                pendingStopAction = { viewModel.stopNativeAndroidWorker() }
                            },
                            enabled = state.busyMessage == null,
                            shape = RoundedCornerShape(14.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        ) {
                            Icon(Icons.Default.Stop, contentDescription = null, tint = MaterialTheme.colorScheme.error, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("Stop", color = MaterialTheme.colorScheme.error, maxLines = 1, softWrap = false)
                        }
                    } else if (state.nativeWorkerEnrolled) {
                        OutlinedButton(
                            onClick = { viewModel.startNativeAndroidWorker() },
                            enabled = state.busyMessage == null,
                            shape = RoundedCornerShape(14.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        ) {
                            Icon(Icons.Default.PlayArrow, contentDescription = null, modifier = Modifier.size(16.dp))
                            Spacer(Modifier.width(4.dp))
                            Text("Start", maxLines = 1, softWrap = false)
                        }
                    }
                    if (state.nativeWorkerEnrolled || state.nativeWorkerRunning) {
                        OutlinedButton(
                            onClick = { viewModel.readNativeAndroidWorkerLogs() },
                            shape = RoundedCornerShape(14.dp),
                            contentPadding = PaddingValues(horizontal = 12.dp, vertical = 10.dp),
                        ) {
                            Text("Logs", maxLines = 1, softWrap = false)
                        }
                    }
                }
            }
        }

        if (state.lastOutput.isNotBlank()) {
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.surfaceContainerLowest,
                border = BorderStroke(1.dp, MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.35f)),
                modifier = Modifier.fillMaxWidth(),
            ) {
                Column(modifier = Modifier.fillMaxWidth()) {
                    Row(
                        modifier = Modifier
                            .fillMaxWidth()
                            .padding(start = 14.dp, end = 6.dp, top = 4.dp),
                        horizontalArrangement = Arrangement.SpaceBetween,
                        verticalAlignment = Alignment.CenterVertically,
                    ) {
                        Text(
                            text = "OUTPUT",
                            style = MaterialTheme.typography.labelSmall,
                            color = MaterialTheme.colorScheme.onSurfaceVariant,
                        )
                        Row {
                            IconButton(
                                onClick = {
                                    val cm = context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                                    cm.setPrimaryClip(ClipData.newPlainText("DevShell Output", state.lastOutput))
                                    Toast.makeText(context, "Output copied", Toast.LENGTH_SHORT).show()
                                },
                                modifier = Modifier.size(32.dp),
                            ) {
                                Icon(
                                    Icons.Default.ContentCopy,
                                    contentDescription = "Copy output",
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                            IconButton(
                                onClick = { viewModel.clearArchOutput() },
                                modifier = Modifier.size(32.dp),
                            ) {
                                Icon(
                                    Icons.Default.Close,
                                    contentDescription = "Clear output",
                                    tint = MaterialTheme.colorScheme.onSurfaceVariant,
                                    modifier = Modifier.size(16.dp),
                                )
                            }
                        }
                    }
                    Text(
                        text = state.lastOutput,
                        fontFamily = FontFamily.Monospace,
                        fontSize = 11.sp,
                        color = MaterialTheme.colorScheme.onSurfaceVariant,
                        modifier = Modifier
                            .fillMaxWidth()
                            .heightIn(max = 220.dp)
                            .verticalScroll(rememberScrollState())
                            .padding(start = 14.dp, end = 14.dp, bottom = 12.dp),
                    )
                }
            }
        }

        SectionCard(
            title = "App & Worker Updates",
            icon = Icons.Default.SystemUpdate,
            trailing = {
                StatusPill(
                    label = "v${appUpdateState.currentVersion}",
                    color = if (appUpdateState.availableRelease != null) {
                        StatusAmber
                    } else {
                        MaterialTheme.colorScheme.primary
                    },
                )
            },
        ) {
            Text(
                text = "Bundled Android and Arch Workers update exclusively through signed APK releases.",
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
            )
            if (appUpdateState.checking || appUpdateState.downloading) {
                LinearProgressIndicator(modifier = Modifier.fillMaxWidth())
            }
            appUpdateState.statusMessage?.let { msg ->
                Text(
                    text = msg,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.primary,
                )
            }
            appUpdateState.errorMessage?.let { err ->
                Text(
                    text = err,
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.error,
                )
            }
            val release = appUpdateState.availableRelease
            if (release != null && release.releaseNotes.isNotBlank()) {
                Text(
                    text = release.releaseNotes.take(280),
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
            }
            Row(
                horizontalArrangement = Arrangement.spacedBy(10.dp),
                modifier = Modifier.fillMaxWidth(),
            ) {
                OutlinedButton(
                    onClick = { viewModel.checkForAppUpdate() },
                    enabled = !appUpdateState.checking && !appUpdateState.downloading,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.weight(1f),
                ) {
                    Icon(Icons.Default.Refresh, contentDescription = null, modifier = Modifier.size(16.dp))
                    Spacer(Modifier.width(6.dp))
                    Text("Check")
                }
                if (release != null) {
                    Button(
                        onClick = { viewModel.downloadAndInstallAppUpdate() },
                        enabled = !appUpdateState.checking && !appUpdateState.downloading,
                        shape = RoundedCornerShape(14.dp),
                        modifier = Modifier.weight(1f),
                    ) {
                        Icon(Icons.Default.Download, contentDescription = null, modifier = Modifier.size(16.dp))
                        Spacer(Modifier.width(6.dp))
                        Text(
                            if (appUpdateState.downloadedApkPath != null) {
                                "Install v${release.version}"
                            } else {
                                "Update to v${release.version}"
                            },
                        )
                    }
                }
            }
        }
    }

    if (showResetConfirm) {
        AlertDialog(
            onDismissRequest = { showResetConfirm = false },
            title = { Text("Reset Arch Rootfs?") },
            text = {
                Text(
                    if (isProotMode) {
                        "This stops the PRoot container and deletes the app's local Arch rootfs so you can install cleanly."
                    } else {
                        "This stops the container and deletes /data/local/devshell/arch-rootfs so you can install cleanly."
                    },
                )
            },
            confirmButton = {
                TextButton(
                    onClick = {
                        showResetConfirm = false
                        viewModel.resetArchRootfs()
                    },
                ) {
                    Text("Reset", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { showResetConfirm = false }) { Text("Cancel") }
            },
        )
    }

    val overwriteAction = pendingOverwriteAction
    if (overwriteAction != null) {
        AlertDialog(
            onDismissRequest = { pendingOverwriteAction = null },
            title = { Text("Replace Existing Rootfs?") },
            text = { Text(pendingOverwriteLabel) },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingOverwriteAction = null
                        overwriteAction()
                    },
                ) {
                    Text("Replace", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingOverwriteAction = null }) { Text("Cancel") }
            },
        )
    }

    val stopAction = pendingStopAction
    if (stopAction != null) {
        AlertDialog(
            onDismissRequest = { pendingStopAction = null },
            title = { Text(pendingStopTitle) },
            text = { Text(pendingStopMessage) },
            confirmButton = {
                TextButton(
                    onClick = {
                        pendingStopAction = null
                        stopAction()
                    },
                ) {
                    Text("Stop", color = MaterialTheme.colorScheme.error)
                }
            },
            dismissButton = {
                TextButton(onClick = { pendingStopAction = null }) { Text("Cancel") }
            },
        )
    }

    // Power-user BottomSheet for custom tarball URL / mirror
    if (showCustomRootfsSheet) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { showCustomRootfsSheet = false },
            sheetState = sheetState,
            containerColor = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 20.dp)
                    .padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("Custom Rootfs Source", style = MaterialTheme.typography.titleLarge)
                Text(
                    text = "Rootfs archives are extracted with root privileges. Use trusted HTTPS sources and verify SHA-256 digests when importing custom archives.",
                    style = MaterialTheme.typography.bodySmall,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                )
                OutlinedTextField(
                    value = customUrl,
                    onValueChange = { customUrl = it },
                    label = { Text("Tarball URL (.tar.gz / .tar.zst)") },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    trailingIcon = {
                        IconButton(onClick = {
                            val clip = readClipboard()
                            if (clip.isNotEmpty()) customUrl = clip
                        }) {
                            Icon(Icons.Default.ContentPaste, contentDescription = "Paste URL")
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = customMirror,
                    onValueChange = { customMirror = it },
                    label = { Text("Pacman Mirror") },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = customSha256,
                    onValueChange = { customSha256 = it },
                    label = { Text("Expected SHA-256 (optional, 64 hex)") },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                )
                val isPlainHttp = customUrl.trim().startsWith("http://", ignoreCase = true)
                if (isPlainHttp) {
                    Row(
                        verticalAlignment = Alignment.CenterVertically,
                        modifier = Modifier.fillMaxWidth(),
                    ) {
                        Checkbox(
                            checked = allowInsecureCustomHttp,
                            onCheckedChange = { allowInsecureCustomHttp = it },
                        )
                        Text(
                            text = "Allow unencrypted HTTP download (not recommended without SHA-256)",
                            style = MaterialTheme.typography.bodySmall,
                            color = MaterialTheme.colorScheme.error,
                        )
                    }
                }
                Button(
                    onClick = {
                        showCustomRootfsSheet = false
                        val run = {
                            viewModel.downloadRootfs(
                                url = customUrl,
                                mirror = customMirror,
                                expectedSha256 = customSha256.takeIf { it.isNotBlank() },
                                allowInsecureHttp = allowInsecureCustomHttp,
                            )
                        }
                        if (state.rootfsInstalled) {
                            pendingOverwriteLabel = "Download custom rootfs from $customUrl and replace the existing Arch rootfs?"
                            pendingOverwriteAction = run
                        } else {
                            run()
                        }
                    },
                    enabled = runtimeReady && state.busyMessage == null && customUrl.isNotBlank() && (!isPlainHttp || allowInsecureCustomHttp),
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("Download & Extract")
                }
            }
        }
    }

    // Optional offline fallback BottomSheet for manual worker enroll
    if (showEnrollSheet) {
        val sheetState = rememberModalBottomSheetState(skipPartiallyExpanded = true)
        ModalBottomSheet(
            onDismissRequest = { showEnrollSheet = false },
            sheetState = sheetState,
            containerColor = MaterialTheme.colorScheme.surfaceContainer,
        ) {
            Column(
                modifier = Modifier
                    .fillMaxWidth()
                    .navigationBarsPadding()
                    .padding(horizontal = 20.dp)
                    .padding(bottom = 24.dp),
                verticalArrangement = Arrangement.spacedBy(12.dp),
            ) {
                Text("Manual Worker Enroll", style = MaterialTheme.typography.titleLarge)
                OutlinedTextField(
                    value = enrollController,
                    onValueChange = { enrollController = it },
                    label = { Text("Controller URL") },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    trailingIcon = {
                        IconButton(onClick = {
                            val clip = readClipboard()
                            if (clip.isNotEmpty()) enrollController = clip
                        }) {
                            Icon(Icons.Default.ContentPaste, contentDescription = "Paste URL")
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                OutlinedTextField(
                    value = enrollCode,
                    onValueChange = { enrollCode = it },
                    label = { Text("Device Code") },
                    singleLine = true,
                    shape = RoundedCornerShape(14.dp),
                    trailingIcon = {
                        IconButton(onClick = {
                            val clip = readClipboard()
                            if (clip.isNotEmpty()) enrollCode = clip
                        }) {
                            Icon(Icons.Default.ContentPaste, contentDescription = "Paste Code")
                        }
                    },
                    modifier = Modifier.fillMaxWidth(),
                )
                Button(
                    onClick = {
                        showEnrollSheet = false
                        viewModel.enrollLocalWorker(enrollController, enrollCode)
                    },
                    enabled = enrollController.isNotBlank() && enrollCode.isNotBlank(),
                    shape = RoundedCornerShape(14.dp),
                    modifier = Modifier.fillMaxWidth(),
                ) {
                    Text("Enroll Worker")
                }
            }
        }
    }
}
