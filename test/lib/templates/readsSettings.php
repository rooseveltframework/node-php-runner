<p><?= date_default_timezone_get() ?>|<?= ini_get('precision') ?>|<?= count(spl_autoload_functions()) ?>|<?= var_export(set_error_handler(null), true) ?></p><?php restore_error_handler(); ?>
