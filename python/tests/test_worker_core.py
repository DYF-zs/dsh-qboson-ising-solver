import importlib.util
import io
from pathlib import Path
import unittest
from unittest.mock import patch
import types

import numpy as np

WORKER = Path(__file__).resolve().parents[1] / "qboson_ising_worker" / "worker.py"
spec = importlib.util.spec_from_file_location("qboson_ising_worker.worker", WORKER)
worker = importlib.util.module_from_spec(spec)
assert spec.loader is not None
spec.loader.exec_module(worker)


class WorkerCoreTests(unittest.TestCase):
    def test_solver_worker_requires_authorization_without_opening_a_dialog(self):
        kw = types.SimpleNamespace()
        cim = types.SimpleNamespace(CIMOptimizer=object, TaskMode=object)
        with patch.dict('sys.modules', {'kaiwu': kw, 'kaiwu.cim': cim}), patch.object(worker, '_require_python_310'), patch.object(worker, 'license_available', return_value=False):
            with self.assertRaises(worker.WorkerError) as error:
                worker.KaiwuRuntime()
            self.assertEqual(error.exception.code, 'LICENSE_ERROR')

    def test_solver_uses_the_supplied_task_name_and_retains_it_on_failure(self):
        runtime = object.__new__(worker.KaiwuRuntime)
        runtime.task_name_prefix = 'ising_dsh'
        runtime.interval = 1
        runtime.project_no = None
        runtime.TaskMode = types.SimpleNamespace(OPTIMIZATION='fixture')
        optimizer = types.SimpleNamespace(
            solve=lambda *args, **kwargs: np.array([[1, -1]]),
            get_hamiltonian=lambda: np.array([-2]),
        )
        task_name = 'ising_dsh_fixture'
        with patch.object(runtime, 'CIMOptimizer', create=True, return_value=optimizer) as factory:
            result = runtime.solve([[0, -1], [-1, 0]], task_name)
            self.assertEqual(factory.call_args.kwargs['task_name'], task_name)
            self.assertEqual(result['task_name'], task_name)
        with patch.object(runtime, 'CIMOptimizer', create=True, side_effect=RuntimeError('Fixture failure')):
            with self.assertRaises(worker.WorkerError) as error:
                runtime.solve([[0, -1], [-1, 0]], task_name)
            self.assertEqual(error.exception.details['task_name'], task_name)

    def test_runtime_check_returns_license_states_without_authorization(self):
        for present, valid, expected in [(False, False, 'missing'), (True, False, 'invalid'), (True, True, 'valid')]:
            report = dict(python_310=True, python_version='3.10.22', kaiwu='1.4.3', license_present=present, license_valid=valid)
            with self.subTest(status=expected), patch.object(worker, '_doctor', return_value=report):
                status = worker._check_runtime()
                self.assertEqual(status['environment_status'], 'ready')
                self.assertEqual(status['license_status'], expected)

    def test_invalid_sdk_is_a_check_result(self):
        report = dict(python_310=True, python_version='3.10.22', kaiwu_error='SDK unavailable')
        with patch.object(worker, '_doctor', return_value=report):
            status = worker._check_runtime()
            self.assertEqual(status['environment_status'], 'invalid')
            self.assertEqual(status['license_status'], 'not_checked')

    def test_runtime_check_cli_keeps_normal_missing_license_status(self):
        status = dict(environment_status='ready', license_status='missing')
        with patch('sys.argv', ['worker.py', '--check-runtime']), patch.object(worker, '_isolate_protocol_stdout'), patch.object(worker, '_check_runtime', return_value=status), patch.object(worker, '_write_json') as output, patch.object(worker, '_configure_logging') as log, patch.object(worker, '_serve') as solve:
            self.assertEqual(worker.main(), 0)
            output.assert_called_once_with(status)
            log.assert_not_called()
            solve.assert_not_called()

    def test_validate_matrix(self):
        matrix = worker._validate_matrix([[0, -1], [-1, 0]])
        self.assertEqual(matrix.shape, (2, 2))

    def test_validate_matrix_rejects_non_square(self):
        with self.assertRaises(worker.WorkerError):
            worker._validate_matrix([[0, 1], [1]])

    def test_normalize_result(self):
        result = worker._normalize_solver_result(
            np.array([[1, -1], [-1, -1]]),
            np.array([2.0, -3.0]),
            2,
        )
        self.assertEqual([item["hamiltonian"] for item in result], [-3.0, 2.0])

    def test_normalize_rejects_invalid_spin(self):
        with self.assertRaises(worker.WorkerError):
            worker._normalize_solver_result(np.array([[0, 1]]), np.array([0.0]), 2)


    def test_protocol_json_uses_dedicated_stream(self):
        protocol = io.StringIO()
        previous_protocol = worker._PROTOCOL_STDOUT
        try:
            worker._PROTOCOL_STDOUT = protocol
            worker._write_json({"type": "ready", "python_version": "3.10.0"})
        finally:
            worker._PROTOCOL_STDOUT = previous_protocol
        self.assertEqual(
            protocol.getvalue(),
            '{"type":"ready","python_version":"3.10.0"}\n',
        )


if __name__ == "__main__":
    unittest.main()
