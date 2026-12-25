import 'package:flutter/foundation.dart' show kIsWeb;
import 'package:flutter/services.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_web_plugins/url_strategy.dart';
import 'package:material_ui/material_ui.dart';

import 'core/connection.dart';
import 'core/errors.dart';
import 'core/session.dart';
import 'router.dart';
import 'theme.dart';
import 'widgets/dev_banner.dart';
import 'widgets/states.dart';

Future<void> main() async {
  usePathUrlStrategy();
  WidgetsFlutterBinding.ensureInitialized();
  final connection = await loadConnection();
  // Failures show a message with a retry button; silent automatic retries would hide them.
  runApp(
    ProviderScope(
      retry: (_, _) => null,
      overrides: [initialConnectionProvider.overrideWithValue(connection)],
      child: const OpenVendApp(),
    ),
  );
}

class OpenVendApp extends ConsumerWidget {
  const OpenVendApp({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final session = ref.watch(sessionProvider);
    final dev = ref.watch(devModeProvider);
    return MaterialApp.router(
      title: dev ? 'OpenVend DEV' : 'OpenVend',
      debugShowCheckedModeBanner: false,
      theme: buildTheme(Brightness.light),
      darkTheme: buildTheme(Brightness.dark),
      routerConfig: ref.watch(routerProvider),
      // Nothing routes until we know whether this server has been set up and who is signed in.
      // Screens without an app bar need the status bar's colors from here.
      builder: (context, child) => AnnotatedRegion<SystemUiOverlayStyle>(
        value:
            (dev || Theme.brightnessOf(context) == Brightness.dark
                    ? SystemUiOverlayStyle.light
                    : SystemUiOverlayStyle.dark)
                .copyWith(statusBarColor: Colors.transparent),
        child: _withBanner(dev, switch (session) {
          AsyncData() => child!,
          AsyncError(:final error) => Scaffold(
            body: ErrorState(
              title: "Can't reach OpenVend",
              message: errorText(error),
              onRetry: () => ref.invalidate(sessionProvider),
              secondary: kIsWeb
                  ? null
                  : TextButton(
                      onPressed: () => ref.read(sessionProvider.notifier).changeServer(),
                      child: const Text('Use a different server'),
                    ),
            ),
          ),
          _ => const Scaffold(body: LoadingState()),
        }),
      ),
    );
  }

  Widget _withBanner(bool dev, Widget child) => dev ? DevBanner(child: child) : child;
}
