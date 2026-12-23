import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_web_plugins/url_strategy.dart';
import 'package:material_ui/material_ui.dart';

import 'core/errors.dart';
import 'core/session.dart';
import 'router.dart';
import 'theme.dart';
import 'widgets/states.dart';

void main() {
  usePathUrlStrategy();
  // Failures show a message with a retry button; silent automatic retries would hide them.
  runApp(ProviderScope(retry: (_, _) => null, child: const OpenVendApp()));
}

class OpenVendApp extends ConsumerWidget {
  const OpenVendApp({super.key});

  @override
  Widget build(BuildContext context, WidgetRef ref) {
    final session = ref.watch(sessionProvider);
    return MaterialApp.router(
      title: 'OpenVend',
      debugShowCheckedModeBanner: false,
      theme: buildTheme(Brightness.light),
      darkTheme: buildTheme(Brightness.dark),
      routerConfig: ref.watch(routerProvider),
      // Nothing routes until we know whether this server has been set up and who is signed in.
      builder: (context, child) => switch (session) {
        AsyncData() => child!,
        AsyncError(:final error) => Scaffold(
          body: ErrorState(
            title: "Can't reach OpenVend",
            message: errorText(error),
            onRetry: () => ref.invalidate(sessionProvider),
          ),
        ),
        _ => const Scaffold(body: LoadingState()),
      },
    );
  }
}
