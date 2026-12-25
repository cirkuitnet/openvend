import 'package:material_ui/material_ui.dart';

/// Not a color of the app's own, so nobody takes a dev server for the real one.
const _color = Color(0xFF6A3FA0);

/// Above every screen of a server in dev mode, dialogs and the login included.
class DevBanner extends StatelessWidget {
  const DevBanner({super.key, required this.child});
  final Widget child;

  @override
  Widget build(BuildContext context) => Column(
    children: [
      Material(
        color: _color,
        child: SafeArea(
          bottom: false,
          child: SizedBox(
            width: double.infinity,
            child: Padding(
              padding: const EdgeInsets.symmetric(vertical: 4),
              child: Text(
                'DEV · Test data only',
                textAlign: TextAlign.center,
                style: Theme.of(context).textTheme.labelLarge?.copyWith(color: Colors.white, fontSize: 13),
              ),
            ),
          ),
        ),
      ),
      Expanded(
        child: MediaQuery.removePadding(context: context, removeTop: true, child: child),
      ),
    ],
  );
}
