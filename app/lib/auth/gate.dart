import 'package:material_ui/material_ui.dart';

import '../core/errors.dart';
import '../theme.dart';
import '../widgets/dialogs.dart';
import '../widgets/wordmark.dart';

/// The frame around the welcome and login forms.
class GateForm extends StatefulWidget {
  const GateForm({
    super.key,
    required this.title,
    required this.intro,
    required this.submitLabel,
    required this.onSubmit,
    required this.children,
    this.footer,
  });
  final String title;
  final String intro;
  final String submitLabel;
  final Future<void> Function() onSubmit;
  final List<Widget> children;
  final Widget? footer;

  @override
  State<GateForm> createState() => _GateFormState();
}

class _GateFormState extends State<GateForm> {
  final _form = GlobalKey<FormState>();
  bool _busy = false;
  String? _error;

  Future<void> _submit() async {
    if (_busy) return;
    setState(() => _error = null);
    if (!_form.currentState!.validate()) return;
    setState(() => _busy = true);
    try {
      await widget.onSubmit(); // On success the router moves on.
    } catch (e) {
      if (mounted) setState(() => _error = errorText(e));
    } finally {
      if (mounted) setState(() => _busy = false);
    }
  }

  @override
  Widget build(BuildContext context) => Scaffold(
    body: SafeArea(
      child: Center(
        child: SingleChildScrollView(
          padding: const EdgeInsets.symmetric(horizontal: 24, vertical: 40),
          child: ConstrainedBox(
            constraints: const BoxConstraints(maxWidth: 400),
            child: Form(
              key: _form,
              child: AutofillGroup(
                child: FormSubmitScope(
                  submit: _submit,
                  child: Column(
                    crossAxisAlignment: CrossAxisAlignment.stretch,
                    children: [
                      const Align(alignment: Alignment.centerLeft, child: Wordmark(size: 26)),
                      const SizedBox(height: 36),
                      Semantics(header: true, child: Text(widget.title, style: context.text.headlineMedium)),
                      const SizedBox(height: 8),
                      Text(
                        widget.intro,
                        style: context.text.bodyMedium?.copyWith(color: context.colors.onSurfaceVariant),
                      ),
                      const SizedBox(height: 28),
                      for (final child in widget.children) ...[child, const SizedBox(height: 16)],
                      if (_error != null) ...[ErrorNote(_error!), const SizedBox(height: 16)],
                      const SizedBox(height: 4),
                      FilledButton(
                        onPressed: _busy ? null : _submit,
                        child: Text(_busy ? 'Working…' : widget.submitLabel),
                      ),
                      if (widget.footer != null) ...[const SizedBox(height: 16), widget.footer!],
                    ],
                  ),
                ),
              ),
            ),
          ),
        ),
      ),
    ),
  );
}
