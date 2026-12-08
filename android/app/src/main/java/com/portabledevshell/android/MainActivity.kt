package com.portabledevshell.android

import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import androidx.activity.ComponentActivity
import androidx.activity.SystemBarStyle
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.viewModels
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.consumeWindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.filled.Cloud
import androidx.compose.material.icons.filled.Memory
import androidx.compose.material.icons.filled.Terminal
import androidx.compose.material3.AlertDialog
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.NavigationBar
import androidx.compose.material3.NavigationBarItem
import androidx.compose.material3.NavigationBarItemDefaults
import androidx.compose.material3.Scaffold
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.alpha
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.dp
import androidx.compose.ui.zIndex
import com.portabledevshell.android.ui.AppViewModel
import com.portabledevshell.android.ui.screens.ArchScreen
import com.portabledevshell.android.ui.screens.ControlScreen
import com.portabledevshell.android.ui.screens.TerminalScreen
import com.portabledevshell.android.ui.theme.DevShellTheme

class MainActivity : ComponentActivity() {
    private val vm: AppViewModel by viewModels()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        enableEdgeToEdge(
            statusBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
            navigationBarStyle = SystemBarStyle.dark(Color.TRANSPARENT),
        )
        handleIncomingIntent(intent)
        setContent {
            val themeStyle by vm.themeStyle.collectAsState()
            val selected by vm.selectedDestination.collectAsState()
            val pendingPair by vm.pendingPairConfirmation.collectAsState()
            val savedControlUrl by vm.savedControlUrl.collectAsState()

            DevShellTheme(style = themeStyle) {
                val navItemColors = NavigationBarItemDefaults.colors(
                    selectedIconColor = MaterialTheme.colorScheme.onPrimaryContainer,
                    selectedTextColor = MaterialTheme.colorScheme.primary,
                    indicatorColor = MaterialTheme.colorScheme.primaryContainer,
                    unselectedIconColor = MaterialTheme.colorScheme.onSurfaceVariant,
                    unselectedTextColor = MaterialTheme.colorScheme.onSurfaceVariant,
                )

                Scaffold(
                    containerColor = MaterialTheme.colorScheme.background,
                    bottomBar = {
                        Column(
                            modifier = Modifier
                                .fillMaxWidth()
                                .background(MaterialTheme.colorScheme.surfaceContainerLow),
                        ) {
                            HorizontalDivider(
                                color = MaterialTheme.colorScheme.outlineVariant.copy(alpha = 0.4f),
                            )
                            NavigationBar(
                                containerColor = MaterialTheme.colorScheme.surfaceContainerLow,
                                tonalElevation = 0.dp,
                            ) {
                                NavigationBarItem(
                                    selected = selected == 0,
                                    onClick = { vm.selectDestination(0) },
                                    icon = { Icon(Icons.Default.Terminal, contentDescription = null) },
                                    label = {
                                        Text(
                                            "Terminal",
                                            fontWeight = if (selected == 0) FontWeight.Bold else FontWeight.Medium,
                                        )
                                    },
                                    colors = navItemColors,
                                )
                                NavigationBarItem(
                                    selected = selected == 1,
                                    onClick = { vm.selectDestination(1) },
                                    icon = { Icon(Icons.Default.Cloud, contentDescription = null) },
                                    label = {
                                        Text(
                                            "Control",
                                            fontWeight = if (selected == 1) FontWeight.Bold else FontWeight.Medium,
                                        )
                                    },
                                    colors = navItemColors,
                                )
                                NavigationBarItem(
                                    selected = selected == 2,
                                    onClick = { vm.selectDestination(2) },
                                    icon = { Icon(Icons.Default.Memory, contentDescription = null) },
                                    label = {
                                        Text(
                                            "Arch",
                                            fontWeight = if (selected == 2) FontWeight.Bold else FontWeight.Medium,
                                        )
                                    },
                                    colors = navItemColors,
                                )
                            }
                        }
                    },
                ) { padding ->
                    Box(
                        modifier = Modifier
                            .fillMaxSize()
                            .padding(padding)
                            .consumeWindowInsets(padding),
                    ) {
                        // Both ControlScreen and TerminalScreen stay permanently mounted so
                        // WebDomainSession (WebRTC/instances) and TerminalView (scrollback/focus)
                        // survive tab switches with zero reload or view recreation.
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .zIndex(if (selected == 1) 2f else 0f)
                                .alpha(if (selected == 1) 1f else 0f),
                        ) {
                            ControlScreen(vm, visible = selected == 1)
                        }
                        Box(
                            modifier = Modifier
                                .fillMaxSize()
                                .zIndex(if (selected == 0) 2f else 0f)
                                .alpha(if (selected == 0) 1f else 0f),
                        ) {
                            TerminalScreen(vm, visible = selected == 0)
                        }
                        if (selected == 2) {
                            Box(
                                modifier = Modifier
                                    .fillMaxSize()
                                    .zIndex(3f),
                            ) {
                                ArchScreen(vm)
                            }
                        }
                    }
                }

                val pairCandidate = pendingPair
                if (pairCandidate != null) {
                    val isReplacing = savedControlUrl.isNotBlank()
                    val isPlainHttp = com.portabledevshell.android.bridge.MobilePairUri.isPlainHttp(pairCandidate.webUrl)
                    AlertDialog(
                        onDismissRequest = { vm.dismissPendingPair() },
                        title = {
                            Text(if (isReplacing) "Switch Control Server?" else "Connect to Control Server?")
                        },
                        text = {
                            val details = buildString {
                                if (isReplacing) {
                                    append("Replace the current Control binding ($savedControlUrl) with:\n")
                                } else {
                                    append("Bind this device to:\n")
                                }
                                append("${pairCandidate.webUrl}\n")
                                append("Auth mode: ${pairCandidate.authMode}")
                                if (pairCandidate.pairCode != null) {
                                    append(" (one-time pairing code)")
                                }
                                if (isPlainHttp) {
                                    append("\n\nWarning: this address uses unencrypted LAN HTTP.")
                                }
                                if (isReplacing) {
                                    append("\n\nAny open remote terminal tabs will be closed.")
                                }
                            }
                            Text(details)
                        },
                        confirmButton = {
                            TextButton(onClick = { vm.confirmPendingPair() }) {
                                Text(if (isReplacing) "Switch" else "Connect", fontWeight = FontWeight.Bold)
                            }
                        },
                        dismissButton = {
                            TextButton(onClick = { vm.dismissPendingPair() }) {
                                Text("Cancel")
                            }
                        },
                    )
                }
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingIntent(intent)
    }

    private fun handleIncomingIntent(intent: Intent?) {
        val data = intent?.dataString ?: return
        if (data.startsWith("devshell://pair", ignoreCase = true)) {
            vm.pairFromUri(data, requireConfirmation = true)
        }
    }
}
